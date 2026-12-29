import { describe, it, expect } from "vitest";
import { buildFileFilterOptions, buildTimeFilterOptions } from "../utils/tableOptions";
import { buildExportRows, EXPORT_HEADERS } from "../utils/exportRows";
import type { ImportVersion, PriceRecord } from "../api/db";

const versions: ImportVersion[] = [
  { import_file: "附件1.xlsx", imported_at: "2026-12-29T02:30:05.000Z", count: 3 },
  { import_file: "附件1.xlsx", imported_at: "2026-12-28T01:00:00.000Z", count: 2 },
  { import_file: "附件2.xlsx", imported_at: "2026-12-27T00:00:00.000Z", count: 4 },
];

describe("buildFileFilterOptions", () => {
  it("aggregates counts per file and appends unbatched option", () => {
    const options = buildFileFilterOptions(versions as any);
    expect(options).toEqual([
      { label: "全部版本", value: "" },
      { label: "附件1.xlsx（5 条）", value: "附件1.xlsx" },
      { label: "附件2.xlsx（4 条）", value: "附件2.xlsx" },
      { label: "未分批（历史/手工录入）", value: "__NONE__" },
    ]);
  });
});

describe("buildTimeFilterOptions", () => {
  it("lists all batch times when no file selected, formatted to seconds", () => {
    const options = buildTimeFilterOptions(versions as any, "");
    expect(options[0]).toEqual({ label: "全部时间", value: "" });
    expect(options).toHaveLength(4);
    expect(options[1].label).toContain("2026-12-29 10:30:05");
    expect(options[1].label).toContain("3 条");
  });

  it("only lists times of selected file", () => {
    const options = buildTimeFilterOptions(versions as any, "附件2.xlsx");
    expect(options).toHaveLength(2);
    expect(options[1].value).toBe("2026-12-27T00:00:00.000Z");
  });

  it("returns only all option for unbatched selection", () => {
    const options = buildTimeFilterOptions(versions as any, "__NONE__");
    expect(options).toEqual([{ label: "全部时间", value: "" }]);
  });
});

describe("buildExportRows", () => {
  it("builds header and rows with formatted import time and no updated_at", () => {
    const records: Partial<PriceRecord>[] = [
      {
        category_name: "中压闸阀",
        model: "Z541W-64RL",
        caliber: "DN400",
        price: 76696,
        version: null,
        remark: "备注",
        import_file: "附件1.xlsx",
        imported_at: "2026-12-29T02:30:05.000Z",
      },
      {
        category_name: undefined,
        model: "手工型号",
        caliber: null,
        price: null,
        version: "v1",
        remark: null,
        import_file: null,
        imported_at: null,
      },
    ];
    const rows = buildExportRows(records as PriceRecord[]);
    expect(rows[0]).toEqual(EXPORT_HEADERS);
    expect(EXPORT_HEADERS).toContain("口径");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toEqual([
      "中压闸阀",
      "Z541W-64RL",
      "DN400",
      "76696",
      "",
      "备注",
      "附件1.xlsx",
      "2026-12-29 10:30:05",
    ]);
    expect(rows[2]).toEqual(["", "手工型号", "", "", "v1", "", "", ""]);
  });
});
