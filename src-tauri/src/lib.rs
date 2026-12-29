mod commands;

use std::env;
use tauri_plugin_sql::{Migration, MigrationKind};

pub(crate) fn get_db_url() -> String {
    if cfg!(debug_assertions) {
        let manifest_dir = env!("CARGO_MANIFEST_DIR");
        let path = std::path::Path::new(manifest_dir).join("..").join("app.db");
        let abs = path.canonicalize().unwrap_or(path);
        format!("sqlite:{}", abs.display())
    } else {
        let exe_dir = env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
            .unwrap_or_default();
        let db_path = exe_dir.join("app.db");
        format!("sqlite:{}", db_path.display())
    }
}

pub(crate) fn build_migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "create_categories_table",
            sql: "CREATE TABLE IF NOT EXISTS categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "create_prices_table",
            sql: "CREATE TABLE IF NOT EXISTS prices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category_id INTEGER NOT NULL,
                model TEXT NOT NULL,
                price REAL,
                version TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                remark TEXT,
                FOREIGN KEY (category_id) REFERENCES categories(id)
            );",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "add_import_file_to_prices",
            sql: "ALTER TABLE prices ADD COLUMN import_file TEXT;",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "add_imported_at_to_prices",
            sql: "ALTER TABLE prices ADD COLUMN imported_at DATETIME;",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "create_prices_import_index",
            sql: "CREATE INDEX IF NOT EXISTS idx_prices_import ON prices(import_file, imported_at);",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "add_caliber_to_prices",
            sql: "ALTER TABLE prices ADD COLUMN caliber TEXT;",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "merge_caliber_into_model",
            sql: "UPDATE prices SET model = model || ' ' || caliber WHERE caliber IS NOT NULL AND TRIM(caliber) <> '';",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 8,
            description: "drop_caliber_from_prices",
            sql: "ALTER TABLE prices DROP COLUMN caliber;",
            kind: MigrationKind::Up,
        },
    ]
}

pub fn run() {
    let db_url = get_db_url();

    tauri::Builder::default()
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations(&db_url, build_migrations())
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::import_excel_to_db,
            commands::export_excel,
            commands::db_path,
            commands::score_search_results,
            commands::get_search_total,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    #[tokio::test]
    async fn migrations_keep_legacy_version_rows_and_add_import_columns() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();

        // 先只执行 v1 / v2，模拟旧版本数据库
        for migration in build_migrations().into_iter().filter(|m| m.version <= 2) {
            sqlx::query(migration.sql).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO categories (name) VALUES ('中压闸阀')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO prices (category_id, model, price, version, created_at, updated_at) \
             VALUES (1, 'M1', 10.0, 'v1', '2026-12-29 02:30:00', '2026-12-29 02:30:00')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // 再执行 v3~v5 迁移
        for migration in build_migrations().into_iter().filter(|m| m.version > 2) {
            sqlx::query(migration.sql).execute(&pool).await.unwrap();
        }

        let row: (Option<String>, Option<String>, String) = sqlx::query_as(
            "SELECT import_file, imported_at, version FROM prices WHERE model = 'M1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(row.0, None);
        assert_eq!(row.1, None);
        assert_eq!(row.2, "v1");

        let columns: Vec<(String,)> =
            sqlx::query_as("SELECT name FROM pragma_table_info('prices')")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert!(columns.iter().any(|c| c.0 == "import_file"));
        assert!(columns.iter().any(|c| c.0 == "imported_at"));
        // caliber 列在 v8 已删除
        assert!(!columns.iter().any(|c| c.0 == "caliber"));
    }

    #[tokio::test]
    async fn migrations_merge_existing_caliber_into_model_before_dropping() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();

        // 模拟 v1.0.3 的库：已执行到 v6，含 caliber 数据
        for migration in build_migrations().into_iter().filter(|m| m.version <= 6) {
            sqlx::query(migration.sql).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO categories (name) VALUES ('疏水阀')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO prices (category_id, model, caliber, price) VALUES (1, 'GS11H-16C', 'DN15', 634.0)",
        )
        .execute(&pool)
        .await
        .unwrap();

        for migration in build_migrations().into_iter().filter(|m| m.version > 6) {
            sqlx::query(migration.sql).execute(&pool).await.unwrap();
        }

        let row: (String,) = sqlx::query_as("SELECT model FROM prices WHERE model = 'GS11H-16C DN15'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(row.0, "GS11H-16C DN15");
        let columns: Vec<(String,)> = sqlx::query_as("SELECT name FROM pragma_table_info('prices')")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert!(!columns.iter().any(|c| c.0 == "caliber"));
    }
}
