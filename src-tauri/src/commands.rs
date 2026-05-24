use calamine::{open_workbook, Reader, Xlsx};
use rust_xlsxwriter::Workbook;
use std::env;
use std::fs::File;
use std::io::BufReader;

#[derive(Debug, serde::Serialize)]
pub struct ImportedRow {
    pub sheet_name: String,
    pub model: String,
    pub price: Option<f64>,
}

#[tauri::command]
pub fn import_excel(path: String) -> Result<Vec<ImportedRow>, String> {
    let mut workbook: Xlsx<BufReader<File>> =
        open_workbook(&path).map_err(|e: calamine::XlsxError| e.to_string())?;
    let mut rows: Vec<ImportedRow> = Vec::new();

    for sheet_name in workbook.sheet_names().to_owned() {
        let range = match workbook.worksheet_range(&sheet_name) {
            Ok(r) => r,
            Err(_) => continue,
        };

        for (i, row) in range.rows().enumerate() {
            if i == 0 {
                continue;
            }
            let cells: Vec<String> = row.iter().map(|c| c.to_string()).collect();
            if cells.len() < 4 {
                continue;
            }
            let model = cells[2].trim().to_string();
            if model.is_empty() {
                continue;
            }
            let price = cells[3].trim().parse::<f64>().ok();
            rows.push(ImportedRow {
                sheet_name: sheet_name.clone(),
                model,
                price,
            });
        }
    }

    Ok(rows)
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
    let total = scored.len();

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