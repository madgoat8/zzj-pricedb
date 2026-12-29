use calamine::{open_workbook_auto, Reader};
use rust_xlsxwriter::Workbook;
use sqlx::{SqliteConnection, SqlitePool};
use std::env;
use std::path::Path;
use tauri::Emitter;

#[derive(Debug, serde::Serialize, PartialEq)]
pub struct ImportedRow {
    pub sheet_name: String,
    pub model: String,
    pub caliber: Option<String>,
    pub price: Option<f64>,
}

#[derive(Debug, serde::Serialize)]
pub struct ImportParseResult {
    pub rows: Vec<ImportedRow>,
    pub invalid_price_count: usize,
}

#[derive(Debug, serde::Serialize)]
pub struct ImportSummary {
    pub total: usize,
    pub success: usize,
    pub invalid_price_count: usize,
}

/// 表头归一化：去掉空白字符（含换行、全角空格）
fn normalize_header(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '\u{3000}')
        .collect()
}

/// 数值口径（如 15 / 15.0）统一补 DN 前缀；文本口径原样 trim
fn normalize_caliber(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(v) = s.parse::<f64>() {
        if v.fract() == 0.0 {
            return Some(format!("DN{}", v as i64));
        }
    }
    Some(s.to_string())
}

struct ColumnMap {
    model: usize,
    caliber: Option<usize>,
    price: usize,
}

/// 按表头文本定位列，兼容 2019 / 2021 两种模板
fn find_columns(header: &[String], sheet_name: &str) -> Result<ColumnMap, String> {
    let mut model = None;
    let mut caliber = None;
    let mut price = None;
    for (idx, raw) in header.iter().enumerate() {
        let h = normalize_header(raw);
        if h == "规格型号" || h == "型号" {
            if model.is_none() {
                model = Some(idx);
            }
        } else if h == "口径" {
            if caliber.is_none() {
                caliber = Some(idx);
            }
        } else if h.contains("参考价格") {
            if price.is_none() {
                price = Some(idx);
            }
        }
    }
    let model = model.ok_or_else(|| format!("工作表「{sheet_name}」缺少“规格型号/型号”列"))?;
    let price = price.ok_or_else(|| format!("工作表「{sheet_name}」缺少“参考价格”列"))?;
    Ok(ColumnMap {
        model,
        caliber,
        price,
    })
}

/// 解析 Excel（xlsx / xls 等，按内容自动识别格式）
fn parse_excel_file(path: &str) -> Result<ImportParseResult, String> {
    let mut workbook = open_workbook_auto(path).map_err(|e| e.to_string())?;
    let mut rows: Vec<ImportedRow> = Vec::new();
    let mut invalid_price_count = 0usize;

    for sheet_name in workbook.sheet_names().to_owned() {
        let range = match workbook.worksheet_range(&sheet_name) {
            Ok(r) => r,
            Err(_) => continue,
        };

        let mut iter = range.rows();
        let Some(header_row) = iter.next() else {
            continue;
        };
        let header: Vec<String> = header_row.iter().map(|c| c.to_string()).collect();
        if header.iter().all(|h| normalize_header(h).is_empty()) {
            continue;
        }
        let cols = find_columns(&header, &sheet_name)?;

        for row in iter {
            let cell = |idx: usize| -> String {
                row.get(idx).map(|c| c.to_string()).unwrap_or_default()
            };
            let model = cell(cols.model).trim().to_string();
            if model.is_empty() {
                continue;
            }
            let price_text = cell(cols.price).trim().to_string();
            let price = if price_text.is_empty() {
                None
            } else {
                match price_text.parse::<f64>() {
                    Ok(v) => Some(v),
                    Err(_) => {
                        invalid_price_count += 1;
                        None
                    }
                }
            };
            let caliber = cols
                .caliber
                .and_then(|idx| normalize_caliber(&cell(idx)));
            rows.push(ImportedRow {
                sheet_name: sheet_name.clone(),
                model,
                caliber,
                price,
            });
        }
    }

    Ok(ImportParseResult {
        rows,
        invalid_price_count,
    })
}

/// 在调用方的事务中写入分类与价格行
async fn insert_import_rows<F: FnMut(usize, usize)>(
    conn: &mut SqliteConnection,
    rows: &[ImportedRow],
    file_name: &str,
    imported_at: &str,
    mut on_progress: F,
) -> Result<usize, sqlx::Error> {
    let mut categories: Vec<&str> = rows.iter().map(|r| r.sheet_name.as_str()).collect();
    categories.sort_unstable();
    categories.dedup();

    for name in categories {
        sqlx::query("INSERT OR IGNORE INTO categories (name) VALUES (?)")
            .bind(name)
            .execute(&mut *conn)
            .await?;
    }

    let existing: Vec<(i64, String)> =
        sqlx::query_as("SELECT id, name FROM categories")
            .fetch_all(&mut *conn)
            .await?;
    let name_to_id: std::collections::HashMap<String, i64> =
        existing.into_iter().map(|(id, name)| (name, id)).collect();

    let total = rows.len();
    let mut success = 0usize;
    for (index, row) in rows.iter().enumerate() {
        let Some(category_id) = name_to_id.get(&row.sheet_name) else {
            continue;
        };
        sqlx::query(
            "INSERT INTO prices (category_id, model, caliber, price, import_file, imported_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(category_id)
        .bind(&row.model)
        .bind(&row.caliber)
        .bind(row.price)
        .bind(file_name)
        .bind(imported_at)
        .bind(imported_at)
        .bind(imported_at)
        .execute(&mut *conn)
        .await?;
        success += 1;
        if (index + 1) % 500 == 0 || index + 1 == total {
            on_progress(index + 1, total);
        }
    }
    Ok(success)
}

/// 导入 Excel 并在单个事务中写入数据库
#[tauri::command]
pub async fn import_excel_to_db(
    app: tauri::AppHandle,
    path: String,
) -> Result<ImportSummary, String> {
    let file_name = Path::new(&path)
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| path.clone());

    let parse_path = path.clone();
    let parsed = tauri::async_runtime::spawn_blocking(move || parse_excel_file(&parse_path))
        .await
        .map_err(|e| e.to_string())??;

    let total = parsed.rows.len();
    if total == 0 {
        return Ok(ImportSummary {
            total: 0,
            success: 0,
            invalid_price_count: parsed.invalid_price_count,
        });
    }

    let db_url = crate::get_db_url();
    let pool = SqlitePool::connect(&db_url)
        .await
        .map_err(|e| e.to_string())?;
    let imported_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    let success = insert_import_rows(
        &mut tx,
        &parsed.rows,
        &file_name,
        &imported_at,
        |current, total| {
            let _ = app.emit(
                "import-progress",
                serde_json::json!({ "current": current, "total": total }),
            );
        },
    )
    .await
    .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    pool.close().await;

    Ok(ImportSummary {
        total,
        success,
        invalid_price_count: parsed.invalid_price_count,
    })
}

#[tauri::command]
pub fn export_excel(path: String, data: Vec<Vec<String>>) -> Result<(), String> {
    let mut workbook = Workbook::new();
    let worksheet = workbook.add_worksheet();

    for (row_idx, row) in data.iter().enumerate() {
        for (col_idx, val) in row.iter().enumerate() {
            worksheet
                .write_string(row_idx as u32, col_idx as u16, val)
                .map_err(|e| e.to_string())?;
        }
    }

    workbook.save(&path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn db_path() -> String {
    if cfg!(debug_assertions) {
        let manifest_dir = env!("CARGO_MANIFEST_DIR");
        let path = std::path::Path::new(manifest_dir).join("..").join("app.db");
        path.canonicalize().unwrap_or(path).display().to_string()
    } else {
        env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
            .unwrap_or_default()
            .join("app.db")
            .display()
            .to_string()
    }
}

// ============ Smart Search ============

/// 价格记录（从前端传入）
#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct PriceRecordForScore {
    pub id: i64,
    pub category_id: i64,
    pub category_name: Option<String>,
    pub model: String,
    pub price: Option<f64>,
    pub version: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub remark: Option<String>,
}

/// 评分后的记录
#[derive(Debug, serde::Serialize)]
pub struct ScoredRecord {
    pub record: PriceRecordForScore,
    pub score: f32,
}

/// 搜索模式
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchMode {
    Exact,
    Smart,
    Glob,
}

/// 搜索评分命令
/// 接收候选集，计算匹配分数并排序返回
#[tauri::command]
pub fn score_search_results(
    candidates: Vec<PriceRecordForScore>,
    keyword: String,
    mode: SearchMode,
    fuzzy_threshold: f32,
    page: i64,
    page_size: i64,
) -> Result<Vec<ScoredRecord>, String> {
    if candidates.is_empty() || keyword.is_empty() {
        return Ok(candidates
            .into_iter()
            .map(|r| ScoredRecord { record: r, score: 0.0 })
            .collect());
    }

    // 解析关键字
    let tokens = parse_keyword(&keyword);

    // 评分每个候选
    let mut scored: Vec<ScoredRecord> = candidates
        .into_iter()
        .map(|record| {
            let score = calculate_score(&record.model, &record.remark, &tokens, &mode, fuzzy_threshold);
            ScoredRecord { record, score }
        })
        .filter(|s| s.score > 0.0) // 过滤无匹配的
        .collect();

    // 按分数降序排序
    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));

    // 分页
    let start = ((page - 1) * page_size) as usize;
    let page_size_usize = page_size as usize;

    // 返回分页后的结果
    Ok(scored.into_iter().skip(start).take(page_size_usize).collect())
}

/// 获取搜索结果总数
#[tauri::command]
pub fn get_search_total(
    candidates: Vec<PriceRecordForScore>,
    keyword: String,
    mode: SearchMode,
    fuzzy_threshold: f32,
) -> Result<i64, String> {
    if candidates.is_empty() || keyword.is_empty() {
        return Ok(candidates.len() as i64);
    }

    let tokens = parse_keyword(&keyword);

    let count = candidates
        .iter()
        .filter(|record| {
            let score = calculate_score(&record.model, &record.remark, &tokens, &mode, fuzzy_threshold);
            score > 0.0
        })
        .count();

    Ok(count as i64)
}

/// 解析关键字
fn parse_keyword(keyword: &str) -> Vec<String> {
    keyword
        .split_whitespace()
        .map(|s| s.to_lowercase())
        .collect()
}

/// 计算单条记录的匹配分数
fn calculate_score(
    model: &str,
    remark: &Option<String>,
    tokens: &[String],
    mode: &SearchMode,
    fuzzy_threshold: f32,
) -> f32 {
    let model_lower = model.to_lowercase();
    let remark_lower = remark.as_ref().map(|s| s.to_lowercase());

    let mut total_score = 0.0;

    for token in tokens {
        let token_score = match mode {
            SearchMode::Exact => {
                // 精确模式：LIKE 匹配（前端已做，这里只给分数）
                if model_lower.contains(token) || remark_lower.as_ref().map(|r| r.contains(token)).unwrap_or(false) {
                    100.0
                } else {
                    0.0
                }
            }
            SearchMode::Glob => {
                // 通配符模式：支持 * 和 ?
                let pattern = glob_pattern_from_token(token);
                if glob_match(&model_lower, &pattern) {
                    80.0
                } else if let Some(ref r) = remark_lower {
                    if glob_match(r, &pattern) {
                        70.0
                    } else {
                        0.0
                    }
                } else {
                    0.0
                }
            }
            SearchMode::Smart => {
                // 智能模式：模糊 + 通配符
                // 先检查通配符
                let pattern = glob_pattern_from_token(token);
                if glob_match(&model_lower, &pattern) {
                    80.0
                } else {
                    // 模糊匹配
                    let fuzzy_score = fuzzy_match_score(&model_lower, token);
                    if fuzzy_score >= fuzzy_threshold {
                        fuzzy_score * 60.0
                    } else if let Some(ref r) = remark_lower {
                        let remark_score = fuzzy_match_score(r, token);
                        if remark_score >= fuzzy_threshold {
                            remark_score * 50.0
                        } else {
                            0.0
                        }
                    } else {
                        0.0
                    }
                }
            }
        };
        total_score += token_score;
    }

    // 多关键字：取平均
    if tokens.len() > 1 {
        total_score / tokens.len() as f32
    } else {
        total_score
    }
}

/// 将 token 转为 glob 模式
/// 如果用户输入了 * 或 ?，保持原样
/// 否则在两端加 *（模糊匹配任意位置）
fn glob_pattern_from_token(token: &str) -> String {
    if token.contains('*') || token.contains('?') {
        token.to_string()
    } else {
        format!("*{}*", token)
    }
}

/// 简单 glob 匹配
/// * 匹配任意字符序列
/// ? 匹配单个字符
fn glob_match(text: &str, pattern: &str) -> bool {
    let text_chars: Vec<char> = text.chars().collect();
    let pattern_chars: Vec<char> = pattern.chars().collect();
    glob_match_recursive(&text_chars, &pattern_chars, 0, 0)
}

fn glob_match_recursive(text: &[char], pattern: &[char], ti: usize, pi: usize) -> bool {
    // 模式结束
    if pi >= pattern.len() {
        return ti >= text.len();
    }

    // 文本结束
    if ti >= text.len() {
        // 模式只剩下 * 可以匹配空
        return pattern[pi..].iter().all(|c| *c == '*');
    }

    let p = pattern[pi];

    match p {
        '*' => {
            // * 匹配 0 个或多个字符
            // 尝试跳过 0 个、1 个、... 直到匹配
            for skip in 0..=(text.len() - ti) {
                if glob_match_recursive(text, pattern, ti + skip, pi + 1) {
                    return true;
                }
            }
            false
        }
        '?' => {
            // ? 匹配单个字符
            glob_match_recursive(text, pattern, ti + 1, pi + 1)
        }
        _ => {
            // 普通字符，必须精确匹配
            if text[ti] == p {
                glob_match_recursive(text, pattern, ti + 1, pi + 1)
            } else {
                false
            }
        }
    }
}

/// 模糊匹配评分（基于 Levenshtein 距离）
/// 返回 0.0 ~ 1.0 的相似度分数
fn fuzzy_match_score(text: &str, pattern: &str) -> f32 {
    // 如果 pattern 是 text 的子串，高分
    if text.contains(pattern) {
        return 1.0;
    }

    // 计算 Levenshtein 距离
    let distance = levenshtein_distance(text, pattern);

    // 相似度 = 1 - distance / max_len
    let max_len = text.len().max(pattern.len());
    if max_len == 0 {
        return 1.0;
    }

    1.0 - (distance as f32 / max_len as f32)
}

/// Levenshtein 编辑距离
fn levenshtein_distance(a: &str, b: &str) -> usize {
    let a_len = a.len();
    let b_len = b.len();

    if a_len == 0 {
        return b_len;
    }
    if b_len == 0 {
        return a_len;
    }

    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();

    // DP 矩阵
    let mut dp = vec![vec![0; b_len + 1]; a_len + 1];

    // 初始化
    for i in 0..=a_len {
        dp[i][0] = i;
    }
    for j in 0..=b_len {
        dp[0][j] = j;
    }

    // 计算
    for i in 1..=a_len {
        for j in 1..=b_len {
            let cost = if a_chars[i - 1] == b_chars[j - 1] { 0 } else { 1 };
            dp[i][j] = std::cmp::min(
                std::cmp::min(dp[i - 1][j] + 1, dp[i][j - 1] + 1),
                dp[i - 1][j - 1] + cost,
            );
        }
    }

    dp[a_len][b_len]
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE prices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category_id INTEGER NOT NULL,
                model TEXT NOT NULL,
                caliber TEXT,
                price REAL,
                version TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                remark TEXT,
                import_file TEXT,
                imported_at DATETIME
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[test]
    fn parse_excel_file_reads_rows_and_counts_invalid_prices() {
        let mut workbook = Workbook::new();
        let worksheet = workbook.add_worksheet();
        worksheet.set_name("中压闸阀").unwrap();
        worksheet.write_string(0, 0, "序号").unwrap();
        worksheet.write_string(0, 1, "名称").unwrap();
        worksheet.write_string(0, 2, "规格型号").unwrap();
        worksheet.write_string(0, 3, "参考价格").unwrap();
        worksheet.write_string(1, 2, "Z541W-64RL DN400").unwrap();
        worksheet.write_string(1, 3, "76696").unwrap();
        worksheet.write_string(2, 2, "M2").unwrap();
        worksheet.write_string(2, 3, "¥1,234").unwrap();
        worksheet.write_string(3, 2, "M3").unwrap();

        let path = std::env::temp_dir().join(format!(
            "zzj_price_parse_test_{}.xlsx",
            std::process::id()
        ));
        workbook.save(&path).unwrap();

        let parsed = parse_excel_file(path.to_str().unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(parsed.rows.len(), 3);
        assert_eq!(parsed.rows[0].sheet_name, "中压闸阀");
        assert_eq!(parsed.rows[0].model, "Z541W-64RL DN400");
        assert_eq!(parsed.rows[0].caliber, None);
        assert_eq!(parsed.rows[0].price, Some(76696.0));
        assert_eq!(parsed.rows[1].price, None);
        assert_eq!(parsed.rows[2].price, None);
        assert_eq!(parsed.invalid_price_count, 1);
    }

    #[test]
    fn parse_excel_file_matches_columns_by_header_with_caliber() {
        let mut workbook = Workbook::new();
        let worksheet = workbook.add_worksheet();
        worksheet.set_name("低压闸阀").unwrap();
        worksheet.write_string(0, 0, "序号").unwrap();
        worksheet.write_string(0, 1, "名称").unwrap();
        worksheet.write_string(0, 2, "规格型号").unwrap();
        worksheet.write_string(0, 3, "口径").unwrap();
        worksheet.write_string(0, 4, "参考价格\n（元）").unwrap();
        worksheet.write_string(1, 2, "KZ11Y-16C").unwrap();
        worksheet.write_string(1, 3, "DN20").unwrap();
        worksheet.write_string(1, 4, "149").unwrap();
        worksheet.write_string(2, 2, "KZ41Y-16C").unwrap();
        worksheet.write_string(2, 3, "DN25").unwrap();
        worksheet.write_string(2, 4, "337").unwrap();

        let path = std::env::temp_dir().join(format!(
            "zzj_price_parse_caliber_test_{}.xlsx",
            std::process::id()
        ));
        workbook.save(&path).unwrap();

        let parsed = parse_excel_file(path.to_str().unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(parsed.rows.len(), 2);
        assert_eq!(parsed.rows[0].model, "KZ11Y-16C");
        assert_eq!(parsed.rows[0].caliber.as_deref(), Some("DN20"));
        assert_eq!(parsed.rows[0].price, Some(149.0));
        assert_eq!(parsed.rows[1].caliber.as_deref(), Some("DN25"));
        assert_eq!(parsed.invalid_price_count, 0);
    }

    #[test]
    fn parse_excel_file_handles_water_valve_layout_and_numeric_caliber() {
        let mut workbook = Workbook::new();
        let worksheet = workbook.add_worksheet();
        worksheet.set_name("疏水阀").unwrap();
        // 两行表头，价格在第 9 列（I）
        worksheet.write_string(0, 0, "序号").unwrap();
        worksheet.write_string(0, 1, "阀门型式").unwrap();
        worksheet.write_string(0, 2, "型号").unwrap();
        worksheet.write_string(0, 3, "口径").unwrap();
        worksheet.write_string(0, 4, "材料").unwrap();
        worksheet.write_string(0, 8, "参考价格（元）").unwrap();
        worksheet.write_string(1, 4, "体、盖").unwrap();
        worksheet.write_string(1, 5, "启闭件").unwrap();
        worksheet.write_string(1, 6, "阀座").unwrap();
        worksheet.write_string(1, 7, "过滤网").unwrap();
        worksheet.write_string(2, 1, "杠杆浮球式").unwrap();
        worksheet.write_string(2, 2, "GS11H-16C").unwrap();
        worksheet.write_number(2, 3, 15.0).unwrap();
        worksheet.write_number(2, 8, 634.0).unwrap();

        let path = std::env::temp_dir().join(format!(
            "zzj_price_parse_water_test_{}.xlsx",
            std::process::id()
        ));
        workbook.save(&path).unwrap();

        let parsed = parse_excel_file(path.to_str().unwrap()).unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(parsed.rows.len(), 1);
        assert_eq!(parsed.rows[0].sheet_name, "疏水阀");
        assert_eq!(parsed.rows[0].model, "GS11H-16C");
        assert_eq!(parsed.rows[0].caliber.as_deref(), Some("DN15"));
        assert_eq!(parsed.rows[0].price, Some(634.0));
    }

    #[test]
    fn parse_excel_file_errors_when_required_header_is_missing() {
        let mut workbook = Workbook::new();
        let worksheet = workbook.add_worksheet();
        worksheet.write_string(0, 0, "序号").unwrap();
        worksheet.write_string(0, 1, "随便一列").unwrap();
        worksheet.write_string(1, 0, "1").unwrap();

        let path = std::env::temp_dir().join(format!(
            "zzj_price_parse_bad_header_test_{}.xlsx",
            std::process::id()
        ));
        workbook.save(&path).unwrap();

        let err = parse_excel_file(path.to_str().unwrap()).unwrap_err();
        let _ = std::fs::remove_file(&path);
        assert!(err.contains("缺少"));
    }

    #[tokio::test]
    async fn insert_import_rows_writes_categories_prices_and_progress() {
        let pool = test_pool().await;
        let rows = vec![
            ImportedRow {
                sheet_name: "中压闸阀".into(),
                model: "Z541W-64RL".into(),
                caliber: Some("DN400".into()),
                price: Some(76696.0),
            },
            ImportedRow {
                sheet_name: "中压闸阀".into(),
                model: "M2".into(),
                caliber: None,
                price: None,
            },
        ];
        let mut events = Vec::new();
        let mut tx = pool.begin().await.unwrap();
        let success = insert_import_rows(
            &mut tx,
            &rows,
            "价格.xlsx",
            "2026-12-29T02:30:00.000Z",
            |current, total| events.push((current, total)),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();

        assert_eq!(success, 2);
        assert_eq!(events, vec![(2, 2)]);
        let count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM prices")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count.0, 2);
        let row: (String, Option<String>, Option<f64>, String, String) = sqlx::query_as(
            "SELECT model, caliber, price, import_file, imported_at FROM prices WHERE model = 'Z541W-64RL'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(row.0, "Z541W-64RL");
        assert_eq!(row.1.as_deref(), Some("DN400"));
        assert_eq!(row.2, Some(76696.0));
        assert_eq!(row.3, "价格.xlsx");
        assert_eq!(row.4, "2026-12-29T02:30:00.000Z");
    }

    #[tokio::test]
    async fn import_transaction_rolls_back_on_error() {
        let pool = test_pool().await;
        // 用 CHECK 约束让第二条记录失败，验证整个事务回滚
        sqlx::query("DROP TABLE prices").execute(&pool).await.unwrap();
        sqlx::query(
            "CREATE TABLE prices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category_id INTEGER NOT NULL,
                model TEXT NOT NULL,
                caliber TEXT,
                price REAL CHECK (price IS NULL OR price < 1000),
                version TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                remark TEXT,
                import_file TEXT,
                imported_at DATETIME
            )",
        )
        .execute(&pool)
        .await
        .unwrap();

        let rows = vec![
            ImportedRow {
                sheet_name: "中压闸阀".into(),
                model: "OK".into(),
                caliber: None,
                price: Some(10.0),
            },
            ImportedRow {
                sheet_name: "中压闸阀".into(),
                model: "BAD".into(),
                caliber: None,
                price: Some(2000.0),
            },
        ];
        let mut tx = pool.begin().await.unwrap();
        let result = insert_import_rows(
            &mut tx,
            &rows,
            "价格.xlsx",
            "2026-12-29T02:30:00.000Z",
            |_, _| {},
        )
        .await;
        assert!(result.is_err());
        drop(tx);

        let price_count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM prices")
            .fetch_one(&pool)
            .await
            .unwrap();
        let category_count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM categories")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(price_count.0, 0);
        assert_eq!(category_count.0, 0);
    }
}
