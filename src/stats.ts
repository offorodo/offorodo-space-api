/** Reading statistics. Everything here is counted from recorded rows; nothing is estimated or backfilled. */
import type { Env } from "./index";

const PAGE = 30;

export async function readingStats(env: Env, userId: string, offsetMinutes: number) {
  const zone = `${Number.isInteger(offsetMinutes) && Math.abs(offsetMinutes) <= 14 * 60 ? offsetMinutes : 0} minutes`;
  const since = new Date(Date.now() - 372 * 86_400_000).toISOString();
  const all = async <T>(sql: string, ...values: unknown[]) => (await env.DB.prepare(sql).bind(...values).all<T>()).results;
  const [totals, time, days, finishedDays, months, finishedMonths, completed] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS saved, COALESCE(SUM(p.finished_at IS NOT NULL),0) AS finished,
      COALESCE(SUM(p.finished_at IS NULL AND p.progress>0),0) AS reading
      FROM bookmarks b LEFT JOIN reading_progress p ON p.bookmark_id=b.id WHERE b.user_id=? AND b.kind='reading' AND b.deleted_at IS NULL`)
      .bind(userId).first<{ saved: number; finished: number; reading: number }>(),
    env.DB.prepare("SELECT COALESCE(SUM(active_seconds),0) AS seconds, MIN(started_at) AS since FROM reading_sessions WHERE user_id=? AND active_seconds>0")
      .bind(userId).first<{ seconds: number; since: string | null }>(),
    all<{ day: string; seconds: number }>("SELECT date(started_at,?) AS day, SUM(active_seconds) AS seconds FROM reading_sessions WHERE user_id=? AND started_at>=? AND active_seconds>0 GROUP BY day", zone, userId, since),
    all<{ day: string; finished: number }>("SELECT date(finished_at,?) AS day, COUNT(*) AS finished FROM reading_progress WHERE user_id=? AND finished_at>=? GROUP BY day", zone, userId, since),
    all<{ month: string; seconds: number }>("SELECT strftime('%Y-%m',started_at,?) AS month, SUM(active_seconds) AS seconds FROM reading_sessions WHERE user_id=? AND active_seconds>0 GROUP BY month", zone, userId),
    all<{ month: string; finished: number }>("SELECT strftime('%Y-%m',finished_at,?) AS month, COUNT(*) AS finished FROM reading_progress WHERE user_id=? AND finished_at IS NOT NULL GROUP BY month", zone, userId),
    all(`SELECT p.bookmark_id,p.finished_at,b.title FROM reading_progress p JOIN bookmarks b ON b.id=p.bookmark_id AND b.deleted_at IS NULL
      WHERE p.user_id=? AND p.finished_at IS NOT NULL ORDER BY p.finished_at DESC LIMIT 20`, userId),
  ]);
  const merge = <K extends "day" | "month">(key: K, a: Record<string, any>[], b: Record<string, any>[]) => {
    const rows = new Map<string, Record<string, any>>();
    for (const row of [...a, ...b]) rows.set(row[key], { seconds: 0, finished: 0, ...rows.get(row[key]), ...row });
    return [...rows.values()].sort((x, y) => x[key].localeCompare(y[key]));
  };
  return {
    totals: { ...totals!, unread: totals!.saved - totals!.finished - totals!.reading, seconds: time!.seconds, measured_since: time!.since },
    days: merge("day", days, finishedDays), months: merge("month", months, finishedMonths), completed,
  };
}

/** Newest first. `before` is the cursor returned by the previous page. */
export async function readingHistory(env: Env, userId: string, before: string | null) {
  const [at, id] = before?.split("|") ?? [];
  const rows = (await env.DB.prepare(`SELECT s.id,s.bookmark_id,s.started_at,s.active_seconds,b.title
    FROM reading_sessions s JOIN bookmarks b ON b.id=s.bookmark_id
    WHERE s.user_id=? AND s.active_seconds>0 AND (s.started_at,s.id)<(?,?) ORDER BY s.started_at DESC, s.id DESC LIMIT ${PAGE + 1}`)
    .bind(userId, at || "9999", id || "").all<{ id: string; started_at: string }>()).results;
  const items = rows.slice(0, PAGE), last = items.at(-1);
  return { items, next: rows.length > PAGE && last ? `${last.started_at}|${last.id}` : null };
}
