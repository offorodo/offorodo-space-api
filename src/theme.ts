export const BASES = ["classic", "painted", "paper", "space", "personal"];
export type SavedTheme = { id: string; name: string; base: string; css: string };
export type ThemeState = { active: string; themes: SavedTheme[] };

export async function readTheme(db: D1Database, userId: string): Promise<ThemeState> {
  const row = await db.prepare("SELECT active,themes_json FROM site_theme WHERE user_id=?").bind(userId).first<{ active: string; themes_json: string }>();
  return row ? { active: row.active, themes: JSON.parse(row.themes_json) } : { active: "classic", themes: [] };
}

/** Returns null when anything is invalid, so a bad request never overwrites saved themes. */
export function parseTheme(body: Record<string, unknown> | null): ThemeState | null {
  if (!body || typeof body.active !== "string" || !Array.isArray(body.themes) || body.themes.length > 10) return null;
  const themes: SavedTheme[] = [];
  for (const value of body.themes) {
    const t = (value ?? {}) as Record<string, unknown>;
    const { id, base, css } = t;
    const name = typeof t.name === "string" ? t.name.trim() : "";
    if (typeof id !== "string" || !/^custom-[a-z0-9-]{1,40}$/.test(id) || themes.some((x) => x.id === id)) return null;
    if (!name || name.length > 60 || typeof base !== "string" || !BASES.includes(base)) return null;
    if (typeof css !== "string" || css.length > 50_000 || /<\/style/i.test(css)) return null;
    themes.push({ id, name, base, css });
  }
  const active = body.active;
  return BASES.includes(active) || themes.some((t) => t.id === active) ? { active, themes } : null;
}

export async function writeTheme(db: D1Database, userId: string, state: ThemeState) {
  await db.prepare("INSERT INTO site_theme (user_id,active,themes_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET active=excluded.active,themes_json=excluded.themes_json,updated_at=excluded.updated_at")
    .bind(userId, state.active, JSON.stringify(state.themes), new Date().toISOString()).run();
}

/** What visitors get: only the active look, never the other saved themes. */
export function publicTheme({ active, themes }: ThemeState) {
  const saved = themes.find((t) => t.id === active);
  return saved ? { base: saved.base, css: saved.css } : { base: active, css: "" };
}
