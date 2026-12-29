/**
 * 将数据库中的时间字符串按 UTC 解析。
 * 新数据为 ISO 字符串（带 Z）；旧数据为 "YYYY-MM-DD HH:MM:SS"（SQLite CURRENT_TIMESTAMP，无时区标记，实为 UTC）。
 */
export function parseUtcDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const s = value.trim();
  if (!s) return null;
  const legacy = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s);
  const iso = legacy ? `${s.replace(" ", "T")}Z` : s;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 格式化为北京时间 YYYY-MM-DD HH:mm:ss（精确到秒） */
export function formatBeijingTime(value: string | null | undefined): string {
  if (!value) return "-";
  const d = parseUtcDate(value);
  if (!d) return value;
  const bj = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}`;
}

/** 当前时间的 ISO UTC 字符串，作为统一写入格式 */
export function nowIso(): string {
  return new Date().toISOString();
}
