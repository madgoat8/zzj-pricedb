import { IMPORT_FILTER_NONE, type ImportVersion } from "../api/db";
import { formatBeijingTime } from "./time";

export type FilterOption = {
  label: string;
  value: string;
};

/** 版本（文件名）下拉选项 */
export function buildFileFilterOptions(versions: ImportVersion[]): FilterOption[] {
  const options: FilterOption[] = [{ label: "全部版本", value: "" }];
  const counts = new Map<string, number>();
  for (const v of versions) {
    counts.set(v.import_file, (counts.get(v.import_file) ?? 0) + v.count);
  }
  for (const [file, count] of counts) {
    options.push({ label: `${file}（${count} 条）`, value: file });
  }
  options.push({ label: "未分批（历史/手工录入）", value: IMPORT_FILTER_NONE });
  return options;
}

/** 导入时间下拉选项：选中文件名后只列该文件对应批次；未分批时禁用时间筛选 */
export function buildTimeFilterOptions(
  versions: ImportVersion[],
  selectedFile: string
): FilterOption[] {
  const options: FilterOption[] = [{ label: "全部时间", value: "" }];
  if (selectedFile === IMPORT_FILTER_NONE) return options;
  const counts = new Map<string, number>();
  for (const v of versions) {
    if (selectedFile && v.import_file !== selectedFile) continue;
    counts.set(v.imported_at, (counts.get(v.imported_at) ?? 0) + v.count);
  }
  for (const [importedAt, count] of counts) {
    options.push({ label: `${formatBeijingTime(importedAt)}（${count} 条）`, value: importedAt });
  }
  return options;
}
