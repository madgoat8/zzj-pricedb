import type Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import { nowIso } from "../utils/time";

export interface PriceRecord {
  id: number;
  category_id: number;
  category_name?: string;
  model: string;
  caliber: string | null;
  price: number | null;
  version: string | null;
  created_at: string;
  updated_at: string;
  remark: string | null;
  import_file: string | null;
  imported_at: string | null;
}

export interface PagedResult<T> {
  data: T[];
  total: number;
  /** 智能/通配符候选集达到上限时为 true，结果仅基于最新候选 */
  truncated?: boolean;
}

export interface ScoredRecord {
  record: PriceRecord;
  score: number;
}

export type SearchMode = "exact" | "smart" | "glob";

export interface SearchOptions {
  mode: SearchMode;
  fuzzyThreshold: number;
}

export interface ImportVersion {
  import_file: string;
  imported_at: string;
  count: number;
}

/** 智能/通配符搜索的 SQL 候选集上限 */
export const SEARCH_CANDIDATE_LIMIT = 2000;

export interface ResolvedFiltered {
  records: PriceRecord[];
  truncated: boolean;
}

/**
 * 导入筛选项取值：
 * - null / undefined / ""：不筛选
 * - IMPORT_FILTER_NONE：仅未分批（手工录入 / 历史数据）
 * - 其它字符串：精确匹配 import_file 或 imported_at
 */
export type ImportFilterValue = string | null | undefined;

/** 导入筛选值：表示未分批（手工录入 / 历史数据）的数据 */
export const IMPORT_FILTER_NONE = "__NONE__";

/** 价格列表通用筛选条件 */
export interface PriceFilter {
  categoryId?: number | null;
  keyword?: string;
  importFile?: ImportFilterValue;
  importedAt?: ImportFilterValue;
}

type SqlParam = string | number;

export interface WhereClause {
  where: string;
  params: SqlParam[];
}

function appendImportFilter(
  conditions: string[],
  params: SqlParam[],
  column: "p.import_file" | "p.imported_at",
  value: ImportFilterValue
) {
  if (!value) return;
  if (value === IMPORT_FILTER_NONE) {
    conditions.push(`${column} IS NULL`);
    return;
  }
  params.push(value);
  conditions.push(`${column} = $${params.length}`);
}

/** 单个关键字 → LIKE 模式：* → %、? → _，其余 % _ \ 按字面转义 */
function tokenToLikePattern(token: string): string {
  let like = "";
  let leadingWildcard = false;
  let trailingWildcard = false;
  const chars = [...token];
  chars.forEach((ch, index) => {
    if (ch === "*") {
      like += "%";
      if (index === 0) leadingWildcard = true;
      if (index === chars.length - 1) trailingWildcard = true;
    } else if (ch === "?") {
      like += "_";
    } else if (ch === "%" || ch === "_" || ch === "\\") {
      like += `\\${ch}`;
    } else {
      like += ch;
    }
  });
  if (!leadingWildcard) like = "%" + like;
  if (!trailingWildcard) like = like + "%";
  return like;
}

/** 空格分词（AND）；空白关键字返回空数组（视为不筛选） */
function keywordPatterns(keyword: string | undefined): string[] {
  const trimmed = (keyword ?? "").trim();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).map(tokenToLikePattern);
}

/**
 * 按筛选条件构造 SQL WHERE 子句。
 * 列表、搜索候选集、导出、删除全部共用此口径。
 */
export function buildPriceWhere(filter: PriceFilter = {}): WhereClause {
  const conditions: string[] = [];
  const params: SqlParam[] = [];

  if (filter.categoryId !== null && filter.categoryId !== undefined) {
    params.push(filter.categoryId);
    conditions.push(`p.category_id = $${params.length}`);
  }

  appendImportFilter(conditions, params, "p.import_file", filter.importFile);
  appendImportFilter(conditions, params, "p.imported_at", filter.importedAt);

  for (const pattern of keywordPatterns(filter.keyword)) {
    params.push(pattern);
    conditions.push(
      `(p.model LIKE $${params.length} ESCAPE '\\' OR p.remark LIKE $${params.length} ESCAPE '\\' OR p.caliber LIKE $${params.length} ESCAPE '\\')`
    );
  }

  const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
  return { where, params };
}

/// 获取搜索候选集（SQL 初筛）
/// 用于智能搜索的第一阶段，获取最多 2000 条候选记录
export async function fetchSearchCandidates(
  db: Database,
  filter: PriceFilter,
  limit: number = SEARCH_CANDIDATE_LIMIT
): Promise<PriceRecord[]> {
  const { where, params } = buildPriceWhere(filter);

  // 获取候选集（JOIN categories 获取分类名）
  const dataParams = [...params, limit];
  const limitIdx = params.length + 1;
  const dataSql = `SELECT p.*, c.name as category_name FROM prices p LEFT JOIN categories c ON p.category_id = c.id${where} ORDER BY p.id DESC LIMIT $${limitIdx}`;
  const data: PriceRecord[] = await db.select(dataSql, dataParams);

  return data;
}

/// 智能搜索
/// 两阶段：SQL 初筛 + Rust 评分排序
export async function smartSearch(
  db: Database,
  filter: PriceFilter,
  options: SearchOptions,
  page: number = 1,
  pageSize: number = 50
): Promise<PagedResult<ScoredRecord>> {
  const keyword = (filter.keyword ?? "").trim();

  // 如果无关键字，使用普通查询
  if (!keyword) {
    const result = await fetchPrices(db, filter, page, pageSize);
    return {
      data: result.data.map(r => ({ record: r, score: 0 })),
      total: result.total,
    };
  }

  // 第一阶段：SQL 初筛获取候选集
  const candidates = await fetchSearchCandidates(db, filter);
  const truncated = candidates.length >= SEARCH_CANDIDATE_LIMIT;

  if (candidates.length === 0) {
    return { data: [], total: 0, truncated };
  }

  // 第二阶段：调用 Rust 评分排序
  try {
    // 先获取总数
    const total = await invoke<number>("get_search_total", {
      candidates,
      keyword,
      mode: options.mode,
      fuzzyThreshold: options.fuzzyThreshold,
    });

    if (total === 0) {
      return { data: [], total: 0, truncated };
    }

    // 获取分页后的评分结果
    const scored = await invoke<ScoredRecord[]>("score_search_results", {
      candidates,
      keyword,
      mode: options.mode,
      fuzzyThreshold: options.fuzzyThreshold,
      page,
      pageSize,
    });

    return { data: scored, total, truncated };
  } catch (e: any) {
    // Rust 命令失败，fallback 到普通搜索
    console.error("Smart search failed, fallback to basic:", e);
    const result = await fetchPrices(db, filter, page, pageSize);
    return {
      data: result.data.map(r => ({ record: r, score: 0 })),
      total: result.total,
      truncated: false,
    };
  }
}

export async function fetchPrices(
  db: Database,
  filter: PriceFilter,
  page: number = 1,
  pageSize: number = 50
): Promise<PagedResult<PriceRecord>> {
  const { where, params } = buildPriceWhere(filter);

  // Count total (uses only filter params)
  const countSql = `SELECT COUNT(*) as total FROM prices p${where}`;
  const countResult: { total: number }[] = await db.select(countSql, params);
  const total = countResult[0]?.total ?? 0;

  if (total === 0) {
    return { data: [], total: 0 };
  }

  // Fetch page (adds pagination params)
  const offset = (page - 1) * pageSize;
  const dataParams = [...params, pageSize, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const dataSql = `SELECT p.*, c.name as category_name FROM prices p LEFT JOIN categories c ON p.category_id = c.id${where} ORDER BY p.id DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
  const data: PriceRecord[] = await db.select(dataSql, dataParams);

  return { data, total };
}

/// 查询全部导入批次（文件名 + 导入时间）
export async function fetchImportVersions(db: Database): Promise<ImportVersion[]> {
  const rows: ImportVersion[] = await db.select(
    `SELECT import_file, imported_at, COUNT(*) as count
     FROM prices
     WHERE import_file IS NOT NULL AND imported_at IS NOT NULL
     GROUP BY import_file, imported_at
     ORDER BY imported_at DESC`
  );
  return rows;
}

/// 按筛选条件查询全部记录（不分页）
export async function fetchAllPrices(
  db: Database,
  filter: PriceFilter
): Promise<PriceRecord[]> {
  const { where, params } = buildPriceWhere(filter);
  const sql = `SELECT p.*, c.name as category_name FROM prices p LEFT JOIN categories c ON p.category_id = c.id${where} ORDER BY p.id DESC`;
  return db.select(sql, params);
}

/**
 * 解析当前筛选实际命中的全部记录（导出、删除筛选结果使用）。
 * - 无关键字或精确模式：与列表共用 SQL 条件，返回全部命中行；
 * - 智能 / 通配符模式且有关键字：与列表同源的 SQL 候选集 + Rust 评分，不作分页。
 */
export async function resolveFilteredRecords(
  db: Database,
  filter: PriceFilter,
  options: SearchOptions
): Promise<ResolvedFiltered> {
  const keyword = (filter.keyword ?? "").trim();
  if (!keyword || options.mode === "exact") {
    return { records: await fetchAllPrices(db, filter), truncated: false };
  }

  const candidates = await fetchSearchCandidates(db, filter);
  const truncated = candidates.length >= SEARCH_CANDIDATE_LIMIT;
  if (candidates.length === 0) {
    return { records: [], truncated };
  }

  try {
    const total = await invoke<number>("get_search_total", {
      candidates,
      keyword,
      mode: options.mode,
      fuzzyThreshold: options.fuzzyThreshold,
    });
    if (total === 0) {
      return { records: [], truncated };
    }
    const scored = await invoke<ScoredRecord[]>("score_search_results", {
      candidates,
      keyword,
      mode: options.mode,
      fuzzyThreshold: options.fuzzyThreshold,
      page: 1,
      pageSize: Math.max(total, 1),
    });
    return { records: scored.map((s) => s.record), truncated };
  } catch (e: any) {
    console.error("Resolve filtered records failed, fallback to basic:", e);
    return { records: await fetchAllPrices(db, filter), truncated: false };
  }
}

export async function insertPrice(
  db: Database,
  data: {
    category_id: number;
    model: string;
    caliber: string | null;
    price: number | null;
    version: string | null;
    remark: string | null;
  }
) {
  const now = nowIso();
  return db.execute(
    `INSERT INTO prices (category_id, model, caliber, price, version, remark, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [data.category_id, data.model, data.caliber, data.price, data.version, data.remark, now, now]
  );
}

export async function updatePrice(
  db: Database,
  id: number,
  data: {
    category_id: number;
    model: string;
    caliber: string | null;
    price: number | null;
    version: string | null;
    remark: string | null;
  }
) {
  return db.execute(
    `UPDATE prices SET category_id = $1, model = $2, caliber = $3, price = $4, version = $5, remark = $6, updated_at = $7 WHERE id = $8`,
    [data.category_id, data.model, data.caliber, data.price, data.version, data.remark, nowIso(), id]
  );
}

/** 按 id 删除记录（每批 500 个绑定参数，避免触及 SQLite 变量上限） */
export async function deletePrices(db: Database, ids: number[]) {
  const CHUNK_SIZE = 500;
  let rowsAffected = 0;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map((_, index) => `$${index + 1}`).join(",");
    const result = (await db.execute(
      `DELETE FROM prices WHERE id IN (${placeholders})`,
      chunk
    )) as { rowsAffected?: number };
    rowsAffected += result?.rowsAffected ?? 0;
  }
  return { rowsAffected };
}

export async function insertCategory(db: Database, name: string) {
  return db.execute(`INSERT INTO categories (name) VALUES ($1)`, [name]);
}

export async function updateCategory(db: Database, id: number, name: string) {
  return db.execute(`UPDATE categories SET name = $1 WHERE id = $2`, [name, id]);
}

export async function deleteCategory(db: Database, id: number) {
  await db.execute(`DELETE FROM prices WHERE category_id = $1`, [id]);
  return db.execute(`DELETE FROM categories WHERE id = $1`, [id]);
}
