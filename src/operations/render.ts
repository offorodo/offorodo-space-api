/** https://api-docs.render.com: services, deploys, postgres, key-value, environments. */
import { accepted, failed, pending, succeeded, when, type Action, type Api, type Operator, type Sent, type Outcome, type Target } from "./types";

const API = "https://api.render.com/v1";
const enc = encodeURIComponent;
const KIND: Record<string, string> = { service: "services", postgres: "postgres", keyValue: "key-value" };
const pathOf = (t: Target) => `${API}/${KIND[t.resource.group]}/${enc(t.resource.id)}`;
const FAILED = ["build_failed", "update_failed", "pre_deploy_failed", "canceled"];

function deployOutcome(d: any): Outcome {
  const status = String(d?.status ?? "unknown").replace(/_/g, " ");
  if (d?.status === "live") return succeeded("Render reports the deploy is live.");
  // A deploy that was live and has since been replaced also finished successfully.
  if (d?.status === "deactivated") return succeeded("The deploy finished and has since been replaced.");
  return FAILED.includes(d?.status) ? failed(`Render reports: ${status}.`) : pending(`Render reports: ${status}.`);
}

const deploys = async (api: Api, t: Target) => (await api<any[]>(`${pathOf(t)}/deploys?limit=20`)).map((r) => r.deploy);
const label = (d: any) => [d.commit?.message?.split("\n")[0]?.slice(0, 60), d.commit?.id?.slice(0, 7), when(d.finishedAt ?? d.createdAt)].filter(Boolean).join(", ") || d.id;

const environmentActions = (t: Target): Action[] => !t.resource.projectId ? [] : [
  { id: "env.create", label: "Create environment", risk: "disruptive", effect: `Adds an environment to the project ${t.resource.project}.`, params: [{ name: "name", label: "New environment name" }] },
  ...(t.resource.environmentId && t.resource.environment && t.resource.environment !== t.resource.environmentId && !/^prod/i.test(t.resource.environment) ? [{ id: "env.delete", label: "Delete this environment", risk: "destructive" as const,
    effect: `Deletes the environment ${t.resource.environment} from the project ${t.resource.project}. Render refuses if the environment is protected or not empty.` }] : []),
];

export const renderOperator: Operator = {
  async capabilities(t, api) {
    const notes: string[] = [];
    if (!KIND[t.resource.group]) return { health: t.resource.detail, actions: [], notes: ["Render's API has no start, stop or deploy control for this resource type here."] };
    const x = await api<any>(pathOf(t));
    const suspended = x.suspended === "suspended" || x.status === "suspended";
    // Render only lets the API lift a suspension that a user made.
    const byUser = !x.suspenders?.length || x.suspenders.includes("user");
    const actions: Action[] = [];
    if (suspended) {
      if (byUser) actions.push({ id: "resume", label: "Resume", risk: "disruptive", effect: "Starts it again. Billing for it resumes." });
      else notes.push(`Render suspended this (${x.suspenders.join(", ")}), so it can't be resumed from here.`);
    } else {
      actions.push({ id: "suspend", label: "Suspend", risk: "destructive", effect: "Takes it offline until resumed." });
    }

    if (t.resource.group !== "service") {
      if (t.resource.group === "postgres" && !suspended) actions.push({ id: "restart", label: "Restart", risk: "disruptive", effect: "Restarts the database. Connections drop." });
      return { health: suspended ? "Suspended" : String(x.status ?? "Not reported").replace(/_/g, " "), actions: [...actions, ...environmentActions(t)], notes };
    }

    const list = await deploys(api, t);
    const live = list.find((d: any) => d.status === "live");
    if (!suspended) {
      if (x.type !== "static_site" && x.type !== "cron_job") actions.push({ id: "restart", label: "Restart", risk: "disruptive", effect: "Restarts the running instances." });
      actions.push({ id: "deploy", label: "Deploy latest", risk: "disruptive", effect: x.imagePath ? "Pulls and deploys the service's image." : "Builds and deploys the newest commit on the connected branch." });
      actions.push({ id: "deploy.clean", label: "Clear build cache and deploy", risk: "disruptive", effect: "Deploys without the build cache. Slower than usual." });
      if (live?.commit?.id && x.type !== "cron_job") actions.push({ id: "redeploy", label: "Redeploy current commit", risk: "disruptive", effect: `Deploys ${live.commit.id.slice(0, 7)} again.` });
      const earlier = list.filter((d: any) => d.status === "deactivated");
      if (earlier.length && x.type !== "cron_job") actions.push({ id: "rollback", label: "Roll back", risk: "destructive",
        effect: "Replaces the live deploy with an earlier one. Auto-deploy stays on, so a new push can undo this.",
        params: [{ name: "deployId", label: "Deploy to return to", options: earlier.slice(0, 10).map((d: any) => ({ value: d.id, label: label(d) })) }] });
    }
    const latest = list[0]?.status ? String(list[0].status).replace(/_/g, " ") : "no deploys";
    return { health: suspended ? "Suspended" : `Latest deploy: ${latest}`, actions: [...actions, ...environmentActions(t)], notes };
  },

  checkable: (action) => action === "suspend" || action === "resume",

  async run(t, api, action, params): Promise<Sent> {
    const post = (url: string, body?: unknown) => api(url, { method: "POST", body });
    if (action === "suspend" || action === "resume") { await post(`${pathOf(t)}/${action}`); return { ref: {} }; }
    if (action === "restart") {
      await post(`${pathOf(t)}/restart`);
      return { ref: {}, outcome: accepted("Render accepted the restart. Its API doesn't report when a restart finishes.") };
    }
    if (action === "env.create") {
      const made = await post(`${API}/environments`, { name: params.name, projectId: t.resource.projectId });
      return { ref: {}, outcome: succeeded(`Render created the environment ${made?.name ?? params.name}.`) };
    }
    if (action === "env.delete") {
      await api(`${API}/environments/${enc(t.resource.environmentId!)}`, { method: "DELETE" });
      return { ref: {}, outcome: succeeded("Render deleted the environment.") };
    }
    let body: unknown = {};
    if (action === "deploy.clean") body = { clearCache: "clear" };
    if (action === "redeploy") {
      const live = (await deploys(api, t)).find((d: any) => d.status === "live");
      if (!live?.commit?.id) throw new Error("There is no live commit to redeploy.");
      body = { commitId: live.commit.id };
    }
    const made = action === "rollback" ? await post(`${pathOf(t)}/rollback`, { deployId: params.deployId }) : await post(`${pathOf(t)}/deploys`, body);
    // A queued deploy (202) comes back without an id, so there is nothing to follow.
    return made?.id ? { ref: { deployId: made.id } } : { ref: {}, outcome: accepted("Render queued the deploy. Check the deploy list for its result.") };
  },

  async check(t, api, action, ref) {
    if (action === "suspend" || action === "resume") {
      const x = await api<any>(pathOf(t));
      const suspended = x.suspended === "suspended" || x.status === "suspended";
      if (action === "suspend") return suspended ? succeeded("Render reports it is suspended.") : pending("Waiting for Render to suspend it.");
      return !suspended ? succeeded("Render reports it is no longer suspended.") : pending("Waiting for Render to resume it.");
    }
    return deployOutcome(await api(`${pathOf(t)}/deploys/${enc(ref.deployId)}`));
  },
};
