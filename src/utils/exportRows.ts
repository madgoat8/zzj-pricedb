import type { PriceRecord } from "../api/db";
import { formatBeijingTime } from "./time";

export const EXPORT_HEADERS = [
  "分类",
  "规格型号",
  "口径",
  "参考价格(元)",
  "版本",
  "备注",
  "导入文件",
  "导入时间",
];

/** 将导出记录映射为 Excel 行（含表头，不含修改时间列） */
export function buildExportRows(records: PriceRecord[]): string[][] {
  const rows: string[][] = [EXPORT_HEADERS];
  for (const r of records) {
    rows.push([
      r.category_name ?? "",
      r.model,
      r.caliber ?? "",
      r.price?.toString() ?? "",
      r.version ?? "",
      r.remark ?? "",
      r.import_file ?? "",
      r.imported_at ? formatBeijingTime(r.imported_at) : "",
    ]);
  }
  return rows;
}
