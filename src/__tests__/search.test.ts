import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchSearchCandidates, smartSearch } from "../api/db";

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
    const result = await fetchSearchCandidates(db, null, "DN");
    expect(db.select).toHaveBeenCalledTimes(1);
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("LIMIT");
    expect(params[params.length - 1]).toBe(2000);
  });

  it("splits multi-keyword and adds LIKE conditions", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, null, "DN 闸阀");
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("LIKE $1");
    expect(sql).toContain("LIKE $2");
    expect(params[0]).toBe("%DN%");
    expect(params[1]).toBe("%闸阀%");
  });

  it("converts glob pattern * to LIKE %", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, null, "DN*");
    const [, params] = db.select.mock.calls[0];
    expect(params[0]).toBe("%DN%");
  });

  it("converts glob pattern ? to LIKE _", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, null, "DN?");
    const [, params] = db.select.mock.calls[0];
    expect(params[0]).toBe("%DN_%");
  });

  it("filters by category_id", async () => {
    db.select.mockResolvedValueOnce([]);
    await fetchSearchCandidates(db, 5, "DN");
    const [sql, params] = db.select.mock.calls[0];
    expect(sql).toContain("p.category_id = $1");
    expect(params[0]).toBe(5);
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
    const result = await smartSearch(db, null, "", { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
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
    const result = await smartSearch(db, null, "DN", { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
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
    const result = await smartSearch(db, null, "DN", { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.data).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  it("fallbacks to fetchPrices when invoke fails", async () => {
    const mockCandidates = [{ id: 1, model: "DN15", category_id: 1 }];
    db.select.mockResolvedValueOnce(mockCandidates);
    mockInvoke.mockRejectedValueOnce(new Error("Rust error"));
    // Fallback will call fetchPrices which needs two selects
    db.select
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce(mockCandidates);
    const result = await smartSearch(db, null, "DN", { mode: "smart", fuzzyThreshold: 0.7 }, 1, 50);
    expect(result.data).toHaveLength(1);
    expect(result.total).toBe(1);
  });
});