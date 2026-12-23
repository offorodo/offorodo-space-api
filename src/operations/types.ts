/** What can be done to a resource, according to the provider, right now. */
import type { Resource } from "../providers/types";

export type Risk = "disruptive" | "destructive";
export type Option = { value: string; label: string };
export type Param = { name: string; label: string; options?: Option[] };
export type Action = { id: string; label: string; risk: Risk; effect: string; params?: Param[] };
export type Capabilities = {
  /** The provider's own wording for the resource's current state. */
  health: string;
  actions: Action[];
  /** Why something a person might expect isn't offered. */
  notes: string[];
};
/** Whatever is needed to ask the provider how an operation ended. */
export type Ref = Record<string, string>;
export type Outcome = { state: "pending" | "succeeded" | "failed" | "accepted"; message: string };
export type Sent = { ref: Ref; outcome?: Outcome };
export type Target = { resource: Resource; values: Record<string, string> };
export type Operator = {
  capabilities(target: Target, api: Api): Promise<Capabilities>;
  /** Sends the change. Called only for an action capabilities() has just offered. */
  run(target: Target, api: Api, action: string, params: Record<string, string>): Promise<Sent>;
  /** Reads the result back. Never changes anything. */
  check(target: Target, api: Api, action: string, ref: Ref): Promise<Outcome>;
  /** True when check() can work without an answer from run(), so a timed-out request can still be confirmed. */
  checkable?(action: string): boolean;
};
export type Api = <T = any>(url: string, init?: { method?: string; body?: unknown }) => Promise<T>;

export const pending = (message: string): Outcome => ({ state: "pending", message });
export const succeeded = (message: string): Outcome => ({ state: "succeeded", message });
export const failed = (message: string): Outcome => ({ state: "failed", message });
export const accepted = (message: string): Outcome => ({ state: "accepted", message });
export const when = (v: unknown) => typeof v === "string" || typeof v === "number" ? new Date(v).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
