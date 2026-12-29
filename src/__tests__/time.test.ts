import { describe, it, expect } from "vitest";
import { parseUtcDate, formatBeijingTime } from "../utils/time";

describe("parseUtcDate", () => {
  it("parses ISO UTC string", () => {
    const d = parseUtcDate("2026-12-29T02:30:00.000Z");
    expect(d?.toISOString()).toBe("2026-12-29T02:30:00.000Z");
  });

  it("parses legacy SQLite timestamp as UTC", () => {
    const d = parseUtcDate("2026-12-29 02:30:00");
    expect(d?.toISOString()).toBe("2026-12-29T02:30:00.000Z");
  });

  it("returns null for empty or invalid values", () => {
    expect(parseUtcDate(null)).toBeNull();
    expect(parseUtcDate("")).toBeNull();
    expect(parseUtcDate("not a date")).toBeNull();
  });
});

describe("formatBeijingTime", () => {
  it("formats ISO UTC to Beijing time with seconds", () => {
    expect(formatBeijingTime("2026-12-29T02:30:05.000Z")).toBe("2026-12-29 10:30:05");
  });

  it("formats legacy timestamp with seconds", () => {
    expect(formatBeijingTime("2026-12-29 02:30:05")).toBe("2026-12-29 10:30:05");
  });

  it("returns - for empty value", () => {
    expect(formatBeijingTime(null)).toBe("-");
    expect(formatBeijingTime("")).toBe("-");
  });
});
