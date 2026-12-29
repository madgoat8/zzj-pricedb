import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

let messageMock: Record<string, any>;
let dialogMock: Record<string, any>;

vi.mock("naive-ui", () => ({
  NButton: { name: "NButton", template: "<button @click=\"$emit('click')\"><slot /></button>" },
  NSpace: { name: "NSpace", template: "<div><slot /></div>" },
  NPagination: { name: "NPagination", template: "<div />" },
  NSelect: {
    name: "NSelect",
    props: ["value", "options", "disabled"],
    template: "<div class=\"n-select\" />",
  },
  NIcon: { name: "NIcon", template: "<span><slot /></span>" },
  NSlider: { name: "NSlider", template: "<div />" },
  useMessage: () => messageMock,
  useDialog: () => dialogMock,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../api/db", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchPrices: vi.fn(),
    smartSearch: vi.fn(),
    deletePrices: vi.fn(),
    fetchImportVersions: vi.fn(),
    resolveFilteredRecords: vi.fn(),
  };
});

vi.mock("../api/excel", () => ({
  pickExcelFile: vi.fn(),
  importExcelFile: vi.fn(),
  exportExcel: vi.fn(),
}));

import PriceTable from "../components/PriceTable.vue";
import {
  fetchPrices,
  fetchImportVersions,
  resolveFilteredRecords,
  IMPORT_FILTER_NONE,
} from "../api/db";
import { importExcelFile, pickExcelFile, exportExcel } from "../api/excel";

const mockFetchPrices = fetchPrices as any;
const mockFetchVersions = fetchImportVersions as any;
const mockResolve = resolveFilteredRecords as any;
const mockPickFile = pickExcelFile as any;
const mockImportFile = importExcelFile as any;
const mockExportExcel = exportExcel as any;

function mountTable(overrides: Record<string, any> = {}) {
  return mount(PriceTable, {
    props: {
      db: {} as any,
      categories: [],
      categoryId: null,
      refreshKey: 0,
      ...overrides,
    },
    global: {
      stubs: {
        "n-text": { template: "<span><slot /></span>" },
        "n-input": true,
        "n-data-table": true,
        "n-button": { template: "<button><slot /></button>" },
      },
    },
  });
}

describe("PriceTable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messageMock = { success: vi.fn(), warning: vi.fn(), error: vi.fn() };
    dialogMock = { warning: vi.fn(), error: vi.fn() };
    mockFetchPrices.mockResolvedValue({ data: [], total: 0 });
    mockFetchVersions.mockResolvedValue([
      { import_file: "附件1.xlsx", imported_at: "2026-12-29T02:30:05.000Z", count: 3 },
    ]);
    mockResolve.mockResolvedValue({ records: [], truncated: false });
  });

  it("loads prices and import versions on mount", async () => {
    mountTable();
    await flushPromises();
    expect(mockFetchVersions).toHaveBeenCalledTimes(1);
    expect(mockFetchPrices).toHaveBeenCalledWith(
      expect.anything(),
      { categoryId: null, keyword: "", importFile: null, importedAt: null },
      1,
      50
    );
  });

  it("builds file and time filter options from import versions", async () => {
    const wrapper = mountTable();
    await flushPromises();
    const selects = wrapper.findAllComponents({ name: "NSelect" });
    // 第一个是搜索模式，筛选下拉在后面
    const allOptions = selects.map((s) => s.props("options") as any[]);
    const fileOptions = allOptions.find((opts) => opts.some((o) => o.value === IMPORT_FILTER_NONE));
    expect(fileOptions).toBeTruthy();
    expect(fileOptions!.find((o) => o.value === "附件1.xlsx")!.label).toContain("3 条");
    const timeOptions = allOptions.find((opts) =>
      opts.some((o) => o.label && String(o.label).includes("2026-12-29 10:30:05"))
    );
    expect(timeOptions).toBeTruthy();
  });

  it("warns when import has invalid prices", async () => {
    mockPickFile.mockResolvedValue("/tmp/价格.xlsx");
    mockImportFile.mockResolvedValue({ total: 2, success: 2, invalid_price_count: 1 });
    const wrapper = mountTable();
    await flushPromises();
    const importBtn = wrapper
      .findAll("button")
      .find((b) => b.text().includes("导入 Excel"));
    expect(importBtn).toBeTruthy();
    await importBtn!.trigger("click");
    await flushPromises();
    expect(mockImportFile).toHaveBeenCalledWith("/tmp/价格.xlsx");
    expect(messageMock.success).toHaveBeenCalledWith("导入完成: 2/2 条");
    expect(messageMock.warning).toHaveBeenCalledWith("1 行价格无法解析，已按空价格导入");
  });

  it("shows hint in delete confirm when result is truncated", async () => {
    mockFetchPrices.mockResolvedValueOnce({ data: [], total: 3 });
    mockResolve.mockResolvedValueOnce({
      records: [{ id: 1 }],
      truncated: true,
    });
    const wrapper = mountTable();
    await flushPromises();
    const deleteBtn = wrapper
      .findAll("button")
      .find((b) => b.text().includes("删除筛选结果"));
    expect(deleteBtn).toBeTruthy();
    await deleteBtn!.trigger("click");
    await flushPromises();
    expect(dialogMock.warning).toHaveBeenCalledTimes(1);
    const content = dialogMock.warning.mock.calls[0][0].content as string;
    expect(content).toContain("超过 2000 条候选上限");
  });

  it("warns after export when result is truncated", async () => {
    mockResolve.mockResolvedValueOnce({
      records: [{ id: 1, model: "M1", category_name: "分类" }],
      truncated: true,
    });
    mockExportExcel.mockResolvedValueOnce(true);
    const wrapper = mountTable();
    await flushPromises();
    const exportBtn = wrapper
      .findAll("button")
      .find((b) => b.text().includes("导出 Excel"));
    expect(exportBtn).toBeTruthy();
    await exportBtn!.trigger("click");
    await flushPromises();
    expect(mockExportExcel).toHaveBeenCalledTimes(1);
    expect(messageMock.success).toHaveBeenCalledWith("导出成功，共 1 条");
    expect(messageMock.warning).toHaveBeenCalledWith(
      "结果超过 2000 条候选上限，仅导出最新 2000 条候选"
    );
  });
});
