import type { Context, Resource } from "./types";

export const DETAIL_TTL = 30 * 60_000;
export const nodes = (c: any): any[] => c?.edges?.map((e: any) => e.node) ?? [];
export const iso = (v: unknown): string | null => {
  const d = typeof v === "number" || typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};
/** Turns a clone URL or "owner/name" into a browsable https link. */
export function repoUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const clean = value.replace(/^git@([^:]+):/, "https://$1/").replace(/\.git$/, "");
  if (clean.startsWith("https://")) return clean;
  return /^[\w.-]+\/[\w.-]+$/.test(clean) ? `https://github.com/${clean}` : null;
}

/** Resources needing detail calls: never checked first, then oldest. A recent, unchanged one is reused. */
export function due(resources: Resource[], context: Context): Resource[] {
  return resources.filter((r) => {
    const old = context.previous.get(r.id);
    return context.full || !old?.checkedAt || old.updatedAt !== r.updatedAt || old.status === "deploying"
      || Date.now() - Date.parse(old.checkedAt) > DETAIL_TTL;
  }).sort((a, b) => (context.previous.get(a.id)?.checkedAt ?? "").localeCompare(context.previous.get(b.id)?.checkedAt ?? ""));
}
