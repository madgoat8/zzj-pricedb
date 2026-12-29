import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";

export interface ImportSummary {
  total: number;
  success: number;
  invalid_price_count: number;
}

/** 打开文件对话框选择 Excel 文件，返回绝对路径；取消返回 null */
export async function pickExcelFile(): Promise<string | null> {
  const path = await open({
    multiple: false,
    filters: [{ name: "Excel", extensions: ["xlsx", "xls"] }],
  });
  return path || null;
}

/** 解析 Excel 并在单个事务中写入数据库，返回导入摘要 */
export async function importExcelFile(path: string): Promise<ImportSummary> {
  return invoke("import_excel_to_db", { path });
}

export async function exportExcel(data: string[][]): Promise<boolean> {
  const path = await save({
    filters: [{ name: "Excel", extensions: ["xlsx"] }],
    defaultPath: "价格数据导出.xlsx",
  });
  if (!path) return false;
  await invoke("export_excel", { path, data });
  return true;
}
