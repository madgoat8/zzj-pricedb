import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  fetchPrices,
  fetchImportVersions,
  fetchAllPrices,
  buildPriceWhere,
  insertPrice,
  deletePrices,
  insertCategory,
  updateCategory,
  deleteCategory,
  IMPORT_FILTER_NONE,
} from "../api/db";

function createMockDb() {
  return {
    select: vi.fn().mockResolvedValue([]),
    execute: vi.fn().mockResolvedValue({ rowsAffected: 1 }),
  } as any;
}

describe("buildPriceWhere", () => {
  it("returns empty where for empty filter", () => {
    expect(buildPriceWhere({})).toEqual({ where: "", params: [] });
    expect(buildPriceWhere()).toEqual({ where: "", params: [] });
  });

  it("ignores whitespace-only keyword", () => {
    expect(buildPriceWhere({ keyword: "   \t " })).toEqual({ where: "", params: [] });
  });

  it("splits multi-token keywords into AND conditions", () => {
    const { where, params } = buildPriceWhere({ keyword: "DN 闸阀" });
    expect(where).toContain("p.model LIKE $1 ESCAPE '\\'");
    expect(where).toContain("p.model LIKE $2 ESCAPE '\\'");
    expect(where).toContain("p.caliber LIKE $1 ESCAPE '\\'");
    expect(where).toContain("p.caliber LIKE $2 ESCAPE '\\'");
    expect(params).toEqual(["%DN%", "%闸阀%"]);
  });

  it("escapes LIKE special characters % _ and backslash", () => {
    expect(buildPriceWhere({ keyword: "100%" }).params).toEqual(["%100\\%%"]);
    expect(buildPriceWhere({ keyword: "a_b" }).params).toEqual(["%a\\_b%"]);
    expect(buildPriceWhere({ keyword: "a\\b" }).params).toEqual(["%a\\\\b%"]);
  });

  it("converts glob wildcards * and ?", () => {
    expect(buildPriceWhere({ keyword: "DN*" }).params).toEqual(["%DN%"]);
    expect(buildPriceWhere({ keyword: "DN?" }).params).toEqual(["%DN_%"]);
  });

  it("maps IMPORT_FILTER_NONE to IS NULL", () => {
    const { where, params } = buildPriceWhere({
      importFile: IMPORT_FILTER_NONE,
      importedAt: IMPORT_FILTER_NONE,
    });
    expect(where).toContain("p.import_file IS NULL");
    expect(where).toContain("p.imported_at IS NULL");
    expect(params).toEqual([]);
  });
});

describe("fetchPrices", () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    db = createMockDb();
    db.select
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);
  });

  it("queries count first, skips data when total is 0", async () => {
    await fetchPrices(db, {});
    // Count query only - data query skipped when total=0
    expect(db.select).toHaveBeenCalledTimes(1);
    const [countSql] = db.select.mock.calls[0];
    expect(countSql).toContain("COUNT(*)");
  });

  it("queries both count and data when total > 0", async () => {
    db.select.mockReset();
    db.select
      .mockResolvedValueOnce([{ total: 5 }])
      .mockResolvedValueOnce([{ id: 1, model: "test" }]);
    const result = await fetchPrices(db, {});
    expect(db.select).toHaveBeenCalledTimes(2);
    const [dataSql] = db.select.mock.calls[1];
    expect(dataSql).toContain("SELECT p.*, c.name as category_name");
    expect(result.total).toBe(5);
    expect(result.data).toHaveLength(1);
  });

  it("filters by category_id", async () => {
    await fetchPrices(db, { categoryId: 3 });
    // Count query gets filter params only, data query adds pagination
    const [countSql, countParams] = db.select.mock.calls[0];
    expect(countSql).toContain("p.category_id = $1");
    expect(countParams[0]).toBe(3);
  });

  it("filters by keyword", async () => {
    await fetchPrices(db, { keyword: "DN15" });
    const [countSql, countParams] = db.select.mock.calls[0];
    expect(countSql).toContain("p.model LIKE $1");
    expect(countParams[0]).toBe("%DN15%");
  });

  it("ignores whitespace-only keyword in list query", async () => {
    await fetchPrices(db, { keyword: "   " });
    const [countSql, countParams] = db.select.mock.calls[0];
    expect(countSql).not.toContain("LIKE");
    expect(countParams).toEqual([]);
  });

  it("filters by import_file and imported_at", async () => {
    await fetchPrices(db, { importFile: "a.xlsx", importedAt: "2026-12-29T02:30:00.000Z" });
    const [countSql, countParams] = db.select.mock.calls[0];
    expect(countSql).toContain("p.import_file = $1");
    expect(countSql).toContain("p.imported_at = $2");
    expect(countParams).toEqual(["a.xlsx", "2026-12-29T02:30:00.000Z"]);
  });

  it("supports __NONE__ filter for unbatched rows", async () => {
    await fetchPrices(db, { importFile: IMPORT_FILTER_NONE });
    const [countSql, countParams] = db.select.mock.calls[0];
    expect(countSql).toContain("p.import_file IS NULL");
    expect(countParams).toEqual([]);
  });

  it("applies pagination with LIMIT and OFFSET", async () => {
    db.select.mockReset();
    db.select
      .mockResolvedValueOnce([{ total: 100 }])
      .mockResolvedValueOnce([]);
    await fetchPrices(db, {}, 3, 50);
    const [dataSql, dataParams] = db.select.mock.calls[1];
    expect(dataSql).toContain("LIMIT");
    expect(dataSql).toContain("OFFSET");
    // Last two params are pageSize and offset
    expect(dataParams).toContain(50);
    expect(dataParams).toContain(100); // (3-1)*50
  });

  it("returns PagedResult with data and total", async () => {
    db.select.mockReset();
    db.select
      .mockResolvedValueOnce([{ total: 42 }])
      .mockResolvedValueOnce([{ id: 1, model: "test" }]);
    const result = await fetchPrices(db, {});
    expect(result.total).toBe(42);
    expect(result.data).toHaveLength(1);
  });

  it("uses default page=1 and pageSize=50", async () => {
    db.select.mockReset();
    db.select
      .mockResolvedValueOnce([{ total: 10 }])
      .mockResolvedValueOnce([]);
    await fetchPrices(db, {});
    const [, dataParams] = db.select.mock.calls[1];
    expect(dataParams).toContain(50); // default pageSize
    expect(dataParams).toContain(0);  // default offset for page 1
  });
});

describe("fetchImportVersions", () => {
  it("groups by import_file and imported_at ordered by time desc", async () => {
    const db = createMockDb();
    db.select.mockResolvedValueOnce([
      { import_file: "a.xlsx", imported_at: "2026-12-29T02:30:00.000Z", count: 10 },
    ]);
    const result = await fetchImportVersions(db);
    const [sql] = db.select.mock.calls[0];
    expect(sql).toContain("GROUP BY import_file, imported_at");
    expect(sql).toContain("ORDER BY imported_at DESC");
    expect(result).toHaveLength(1);
    expect(result[0].count).toBe(10);
  });
});

describe("fetchAllPrices", () => {
  it("applies filters without LIMIT", async () => {
    const db = createMockDb();
    await fetchAllPrices(db, {
      categoryId: 2,
      keyword: "DN15",
      importFile: "a.xlsx",
      importedAt: "2026-12-29T02:30:00.000Z",
    });
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("p.category_id = $1");
    expect(sql).toContain("p.import_file = $2");
    expect(sql).toContain("p.imported_at = $3");
    expect(sql).not.toContain("LIMIT");
    expect(params).toEqual([2, "a.xlsx", "2026-12-29T02:30:00.000Z", "%DN15%"]);
  });
});

describe("insertPrice", () => {
  it("executes insert with correct params", async () => {
    const db = createMockDb();
    await insertPrice(db, { category_id: 1, model: "Z15T-10", caliber: "DN15", price: 21, version: "v1", remark: "test" });
    const [sql, params] = db.execute.mock.calls[0];
    expect(sql).toContain("INSERT INTO prices");
    expect(sql).toContain("caliber");
    expect(params.slice(0, 6)).toEqual([1, "Z15T-10", "DN15", 21, "v1", "test"]);
    expect(params[6]).toBe(params[7]);
    expect(params[6]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("handles null values", async () => {
    const db = createMockDb();
    await insertPrice(db, { category_id: 1, model: "Z15T-10 DN15", caliber: null, price: null, version: null, remark: null });
    const [, params] = db.execute.mock.calls[0];
    expect(params.slice(0, 6)).toEqual([1, "Z15T-10 DN15", null, null, null, null]);
  });
});

describe("deletePrices", () => {
  it("deletes by ids", async () => {
    const db = createMockDb();
    await deletePrices(db, [1, 2, 3]);
    const [sql, params] = db.execute.mock.calls[0];
    expect(sql).toContain("DELETE FROM prices WHERE id IN");
    expect(params).toEqual([1, 2, 3]);
  });

  it("chunks ids into batches of 500", async () => {
    const db = createMockDb();
    const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
    const result = await deletePrices(db, ids);
    expect(db.execute).toHaveBeenCalledTimes(3);
    expect(result.rowsAffected).toBe(3);
  });
});

describe("insertCategory", () => {
  it("inserts category name", async () => {
    const db = createMockDb();
    await insertCategory(db, "低压闸阀");
    const [, params] = db.execute.mock.calls[0];
    expect(params).toEqual(["低压闸阀"]);
  });
});

describe("updateCategory", () => {
  it("updates by id", async () => {
    const db = createMockDb();
    await updateCategory(db, 5, "新名称");
    const [, params] = db.execute.mock.calls[0];
    expect(params).toEqual(["新名称", 5]);
  });
});

describe("deleteCategory", () => {
  it("deletes prices first, then category", async () => {
    const db = createMockDb();
    await deleteCategory(db, 3);
    expect(db.execute).toHaveBeenCalledTimes(2);
    const [priceSql, priceParams] = db.execute.mock.calls[0];
    expect(priceSql).toContain("DELETE FROM prices WHERE category_id");
    expect(priceParams).toEqual([3]);
    const [catSql, catParams] = db.execute.mock.calls[1];
    expect(catSql).toContain("DELETE FROM categories WHERE id");
    expect(catParams).toEqual([3]);
  });
});
