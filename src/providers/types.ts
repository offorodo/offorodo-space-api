/** To add a provider: write one Adapter and list it in ./index.ts. The dashboard reads the rest from the API. */
export type Status = "live" | "deploying" | "failed" | "suspended" | "unknown";
export type Deployment = { id: string; status: string; at: string | null };
export type Resource = {
  id: string; project: string | null; name: string; kind: string;
  status: Status; detail: string; url: string | null; dashboardUrl: string | null; updatedAt: string | null;
  /** The listing this came from. A failed listing makes its resources stale, not missing. */
  group: string;
  /** Provider ids used by operations: the Vercel team, and the project and environment the resource sits in. */
  scope?: string | null; projectId?: string | null; environmentId?: string | null;
  workspace?: string | null; environment?: string | null; region?: string | null; plan?: string | null;
  domains?: string[]; repo?: string | null; branch?: string | null; source?: string | null;
  createdAt?: string | null; deployedAt?: string | null; deployments?: Deployment[]; sizeBytes?: number | null;
  /** CPU is in cores, memory in bytes. Only set for resources whose provider reports them. */
  metricsSupported?: boolean; cpu?: number | null; cpuLimit?: number | null; memory?: number | null; memoryLimit?: number | null;
  metricsAt?: string | null; metricsNote?: string | null;
  /** When the per-resource calls (deployments, domains) last succeeded. */
  checkedAt?: string | null;
  sync?: "current" | "stale" | "missing"; lastSeenAt?: string;
};
export type Field = { name: string; label: string; secret: boolean; required: boolean };
/** Authenticated JSON request, counted against the per-sync limit. */
export type Call = <T = any>(url: string, init?: RequestInit) => Promise<T>;
export type Context = {
  /** The last saved inventory, keyed by resource id. */
  previous: Map<string, Resource>;
  /** Full rescan: read every detail again instead of reusing recent ones. */
  full: boolean;
  /** Requests still available in this sync. */
  remaining(): number;
  warn(message: string): void;
  /** A whole listing could not be read, or only partly. */
  failed(group: string, message: string): void;
};
export type Adapter = {
  id: string; name: string; help: string; fields: Field[];
  /** Which field is sent as the bearer token. */
  tokenField: string;
  list(values: Record<string, string>, call: Call, context: Context): Promise<Resource[]>;
  /** Fresh CPU and memory for one resource. */
  metrics?(resource: Resource, call: Call): Promise<Partial<Resource>>;
};
