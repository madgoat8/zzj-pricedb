import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchSearchCandidates, smartSearch, resolveFilteredRecords, SEARCH_CANDIDATE_LIMIT } from "../api/db";

// Mock Tauri invoke
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";

function createMockDb() {
  return {
    select: vi.fn().mockResolvedValue([]),
    execute: vi.fn().mockResolvedValue({ rowsAffected: 1 }),
  } as any;
}

describe("fetchSearchCandidates", () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    db = createMockDb();
    vi.clearAllMocks();
  });

  it("returns candidates with LIMIT", async () => {
    db.select.mockResolvedValueOnce([
      { id: 1, model: "DN15", category_name: "闸阀" },
      { id: 2, model: "DN20", category_name: "闸阀" },
    ]);
    const result = await fetchSearchCandidates(db, { keyword: "DN" });
    expect(db.select).toHaveBeenCalledTimes(1);
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("LIMIT");
    expect(params[params.length - 1]).toBe(2000);
  });

  it("splits multi-keyword and adds LIKE conditions", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, { keyword: "DN 闸阀" });
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("LIKE $1");
    expect(sql).toContain("LIKE $2");
    expect(params[0]).toBe("%DN%");
    expect(params[1]).toBe("%闸阀%");
  });

  it("converts glob pattern * to LIKE %", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, { keyword: "DN*" });
    const [, params] = db.select.mock.calls[0];
    expect(params[0]).toBe("%DN%");
  });

  it("converts glob pattern ? to LIKE _", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, { keyword: "DN?" });
    const [, params] = db.select.mock.calls[0];
    expect(params[0]).toBe("%DN_%");
  });

  it("filters by category_id", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, { categoryId: 5, keyword: "DN" });
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("p.category_id = $1");
    expect(params[0]).toBe(5);
  });

  it("applies import filters and trims whitespace-only keyword", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, {
      keyword: "   ",
      importFile: "a.xlsx",
      importedAt: "2026-12-29T02:30:00.000Z",
    });
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("p.import_file = $1");
    expect(sql).toContain("p.imported_at = $2");
    expect(sql).not.toContain("LIKE");
    expect(params).toEqual(["a.xlsx", "2026-12-29T02:30:00.000Z", 2000]);
  });
});

describe("smartSearch", () => {
  let db: ReturnType<typeof createMockDb>;
  const mockInvoke = invoke as any;

  beforeEach(() => {
    db = createMockDb();
    vi.clearAllMocks();
  });

  it("fallbacks to fetchPrices when no keyword", async () => {
    db.select
      .mockResolvedValueOnce([{ total: 10 }])
      .mockResolvedValueOnce([{ id: 1, model: "test" }]);
    const result = await smartSearch(db, { keyword: "" }, { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.data).toHaveLength(1);
    expect(result.total).toBe(10);
  });

  it("calls Rust score_search_results with candidates", async () => {
    const mockCandidates = [
      { id: 1, model: "DN15", category_id: 1 },
      { id: 2, model: "DN20", category_id: 1 },
    ];
    db.select.mockResolvedValueOnce(mockCandidates);
    mockInvoke.mockResolvedValueOnce(2); // get_search_total
    mockInvoke.mockResolvedValueOnce([
      { record: mockCandidates[0], score: 80 },
      { record: mockCandidates[1], score: 60 },
    ]);
    const result = await smartSearch(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(mockInvoke).toHaveBeenCalledWith("get_search_total", {
      candidates: mockCandidates,
      keyword: "DN",
      mode: "smart",
      fuzzyThreshold: 0.7,
    });
    expect(mockInvoke).toHaveBeenCalledWith("score_search_results", {
      candidates: mockCandidates,
      keyword: "DN",
      mode: "smart",
      fuzzyThreshold: 0.7,
      page: 1,
      pageSize: 50,
    });
    expect(result.data).toHaveLength(2);
    expect(result.total).toBe(2);
  });

  it("returns empty when no candidates", async () => {
    db.select.mockResolvedValueOnce([]);
    const result = await smartSearch(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.data).toHaveLength(0);
    expect(result.total).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("marks truncated when candidates hit the limit", async () => {
    const candidates = Array.from({ length: SEARCH_CANDIDATE_LIMIT }, (_, i) => ({
      id: i + 1,
      model: "DN",
      category_id: 1,
    }));
    db.select.mockResolvedValueOnce(candidates);
    mockInvoke.mockResolvedValueOnce(1);
    mockInvoke.mockResolvedValueOnce([{ record: candidates[0], score: 80 }]);
    const result = await smartSearch(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(result.truncated).toBe(true);
  });

  it("fallbacks to fetchPrices when invoke fails", async () => {
    const mockCandidates = [{ id: 1, model: "DN15", category_id: 1 }];
    db.select.mockResolvedValueOnce(mockCandidates);
    mockInvoke.mockRejectedValueOnce(new Error("Rust error"));
    // Fallback will call fetchPrices which needs two selects
    db.select
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce(mockCandidates);
    const result = await smartSearch(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(result.data).toHaveLength(1);
    expect(result.total).toBe(1);
  });
});

describe("resolveFilteredRecords", () => {
  let db: ReturnType<typeof createMockDb>;
  const mockInvoke = invoke as any;

  beforeEach(() => {
    db = createMockDb();
    vi.clearAllMocks();
  });

  it("uses fetchAllPrices when keyword is empty", async () => {
    db.select.mockResolvedValueOnce([{ id: 1, model: "DN15" }]);
    const result = await resolveFilteredRecords(db, { keyword: "  " }, { mode: "smart", fuzzyThreshold: 0.7 });
    expect(result.records).toHaveLength(1);
    expect(result.truncated).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("uses SQL filter in exact mode even with keyword", async () => {
    db.select.mockResolvedValueOnce([{ id: 1, model: "DN15" }]);
    const result = await resolveFilteredRecords(db, { keyword: "DN" }, { mode: "exact", fuzzyThreshold: 0.7 });
    expect(result.records).toHaveLength(1);
    expect(result.truncated).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
    const [sql] = db.select.mock.calls[0];
    expect(sql).toContain("LIKE $1");
    expect(sql).not.toContain("LIMIT");
  });

  it("uses candidates + Rust scoring in smart mode", async () => {
    const candidates = [
      { id: 1, model: "DN15", category_id: 1 },
      { id: 2, model: "DN20", category_id: 1 },
    ];
    db.select.mockResolvedValueOnce(candidates);
    mockInvoke.mockResolvedValueOnce(1); // get_search_total
    mockInvoke.mockResolvedValueOnce([{ record: candidates[0], score: 80 }]);
    const result = await resolveFilteredRecords(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 });
    expect(result.records).toEqual([candidates[0]]);
    expect(result.truncated).toBe(false);
    expect(mockInvoke).toHaveBeenCalledWith("score_search_results", {
      candidates,
      keyword: "DN",
      mode: "smart",
      fuzzyThreshold: 0.7,
      page: 1,
      pageSize: 1,
    });
  });

  it("returns empty when no candidates", async () => {
    db.select.mockResolvedValueOnce([]);
    const result = await resolveFilteredRecords(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 });
    expect(result).toEqual({ records: [], truncated: false });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("falls back to SQL filter when invoke fails", async () => {
    const candidates = [{ id: 1, model: "DN15", category_id: 1 }];
    db.select.mockResolvedValueOnce(candidates);
    mockInvoke.mockRejectedValueOnce(new Error("Rust error"));
    db.select.mockResolvedValueOnce(candidates);
    const result = await resolveFilteredRecords(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 });
    expect(result).toEqual({ records: candidates, truncated: false });
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it("marks truncated when resolved candidates hit the limit", async () => {
    const candidates = Array.from({ length: SEARCH_CANDIDATE_LIMIT }, (_, i) => ({
      id: i + 1,
      model: "DN",
      category_id: 1,
    }));
    db.select.mockResolvedValueOnce(candidates);
    mockInvoke.mockResolvedValueOnce(1);
    mockInvoke.mockResolvedValueOnce([{ record: candidates[0], score: 80 }]);
    const result = await resolveFilteredRecords(db, { keyword: "DN" }, { mode: "smart", fuzzyThreshold: 0.7 });
    expect(result.records).toEqual([candidates[0]]);
    expect(result.truncated).toBe(true);
  });
});
