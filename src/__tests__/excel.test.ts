import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { pickExcelFile, importExcelFile, exportExcel } from "../api/excel";

const mockInvoke = invoke as any;
const mockOpen = open as any;
const mockSave = save as any;

describe("pickExcelFile", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns selected path", async () => {
    mockOpen.mockResolvedValueOnce("/tmp/附件1.xlsx");
    await expect(pickExcelFile()).resolves.toBe("/tmp/附件1.xlsx");
    expect(mockOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: false,
        filters: [{ name: "Excel", extensions: ["xlsx", "xls"] }],
      })
    );
  });

  it("returns null when dialog is cancelled", async () => {
    mockOpen.mockResolvedValueOnce(null);
    await expect(pickExcelFile()).resolves.toBeNull();
  });
});

describe("importExcelFile", () => {
  beforeEach(() => vi.clearAllMocks());

  it("invokes import_excel_to_db and returns summary", async () => {
    const summary = { total: 3, success: 2, invalid_price_count: 1 };
    mockInvoke.mockResolvedValueOnce(summary);
    await expect(importExcelFile("/tmp/a.xlsx")).resolves.toEqual(summary);
    expect(mockInvoke).toHaveBeenCalledWith("import_excel_to_db", { path: "/tmp/a.xlsx" });
  });

  it("propagates invocation errors", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("解析失败"));
    await expect(importExcelFile("/tmp/bad.xls")).rejects.toThrow("解析失败");
  });
});

describe("exportExcel", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns false when save dialog is cancelled", async () => {
    mockSave.mockResolvedValueOnce(null);
    await expect(exportExcel([["a"]])).resolves.toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("invokes export_excel and returns true", async () => {
    mockSave.mockResolvedValueOnce("/tmp/out.xlsx");
    mockInvoke.mockResolvedValueOnce(undefined);
    await expect(exportExcel([["a"]])).resolves.toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("export_excel", {
      path: "/tmp/out.xlsx",
      data: [["a"]],
    });
  });
});
