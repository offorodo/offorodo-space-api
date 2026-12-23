/** To add a provider: write one Adapter and list it in ./index.ts. The dashboard reads the rest from the API. */
export type Status = "live" | "deploying" | "failed" | "suspended" | "unknown";
export type Resource = {
  id: string; project: string | null; name: string; kind: string;
  status: Status; detail: string; url: string | null; dashboardUrl: string | null; updatedAt: string | null;
};
export type Field = { name: string; label: string; secret: boolean; required: boolean };
/** Authenticated JSON request, counted against the per-sync limit. */
export type Call = <T = any>(url: string, init?: RequestInit) => Promise<T>;
export type Adapter = {
  id: string; name: string; help: string; fields: Field[];
  /** Which field is sent as the bearer token. */
  tokenField: string;
  list(values: Record<string, string>, call: Call, warn: (message: string) => void): Promise<Resource[]>;
};
