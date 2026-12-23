/** https://vercel.com/docs/rest-api: projects (pause, unpause, rollback) and deployments. */
import { failed, pending, succeeded, when, type Action, type Api, type Operator, type Sent, type Target } from "./types";

const API = "https://api.vercel.com";
const enc = encodeURIComponent;
const url = (t: Target, path: string, query = "") => {
  const team = t.resource.scope ?? t.values.teamId;
  const all = [query, team ? `teamId=${enc(team)}` : ""].filter(Boolean).join("&");
  return `${API}${path}${all ? `?${all}` : ""}`;
};
const project = (t: Target, api: Api) => api<any>(url(t, `/v9/projects/${enc(t.resource.id)}`));
const ready = async (t: Target, api: Api): Promise<any[]> =>
  (await api<any>(url(t, "/v6/deployments", `projectId=${enc(t.resource.id)}&target=production&state=READY&limit=20`))).deployments;
const label = (d: any) => [d.meta?.githubCommitMessage?.split("\n")[0]?.slice(0, 60), d.meta?.githubCommitSha?.slice(0, 7), when(d.created)].filter(Boolean).join(", ");

/** Custom environments only. Production and Preview are built in and can't be changed. Null when they can't be read. */
const customEnvironments = (t: Target, api: Api) => api<any>(url(t, `/v9/projects/${enc(t.resource.id)}/custom-environments`)).then(
  (b) => ({ limit: Number(b?.accountLimit?.total ?? 0), list: (b?.environments ?? []) as any[] }), () => null);

export const vercelOperator: Operator = {
  async capabilities(t, api) {
    const [p, list, custom] = await Promise.all([project(t, api), ready(t, api), customEnvironments(t, api)]);
    const current: string | undefined = p.targets?.production?.id;
    const actions: Action[] = [];
    const notes = ["Vercel projects run on demand, so there is no start, stop or restart."];
    actions.push(p.paused
      ? { id: "resume", label: "Resume project", risk: "disruptive", effect: "Unpauses the project so production serves traffic again." }
      : { id: "suspend", label: "Pause project", risk: "destructive", effect: "Visitors to production get a paused page until it is resumed." });
    if (p.link?.type === "github" && p.link.repoId && p.link.productionBranch) actions.push({ id: "deploy", label: "Deploy latest", risk: "disruptive", effect: `Builds ${p.link.productionBranch} and deploys it to production.` });
    else notes.push("Deploying the newest commit needs a connected GitHub repository.");
    if (current) actions.push({ id: "redeploy", label: "Redeploy production", risk: "disruptive", effect: "Rebuilds the current production deployment." });
    const earlier = list.filter((d) => d.uid !== current).slice(0, 10);
    if (current && earlier.length) actions.push({ id: "rollback", label: "Roll back", risk: "destructive",
      effect: "Points production at an earlier deployment. Vercel then stops auto-assigning production domains until you promote one. Hobby plans can only return to the previous deployment.",
      params: [{ name: "deploymentId", label: "Deployment to return to", options: earlier.map((d) => ({ value: d.uid, label: label(d) })) }] });
    if (!custom) notes.push("Custom environments couldn't be read with this key.");
    else {
      if (custom.list.length < custom.limit) actions.push({ id: "env.create", label: "Create environment", risk: "disruptive", effect: `Adds a custom environment to ${t.resource.name}. Use a short name without spaces.`, params: [{ name: "name", label: "New environment name" }] });
      if (custom.list.length) actions.push({ id: "env.remove", label: "Delete an environment", risk: "destructive", effect: `Deletes the chosen custom environment from ${t.resource.name}.`,
        params: [{ name: "environmentId", label: "Environment to delete", options: custom.list.map((e) => ({ value: e.id, label: e.slug })) }] });
      if (!custom.limit && !custom.list.length) notes.push("This Vercel plan has no custom environments. Production and Preview are built in.");
    }
    const state = p.targets?.production?.readyState;
    return { health: p.paused ? "Paused" : state ? `Production: ${String(state).toLowerCase()}` : "No production deployment", actions, notes };
  },

  checkable: (action) => action === "suspend" || action === "resume",

  async run(t, api, action, params): Promise<Sent> {
    const post = (target: string, body?: unknown) => api(target, { method: "POST", body });
    const id = enc(t.resource.id);
    if (action === "suspend" || action === "resume") { await post(url(t, `/v1/projects/${id}/${action === "suspend" ? "pause" : "unpause"}`)); return { ref: {} }; }
    if (action === "env.create") {
      const made = await post(url(t, `/v9/projects/${id}/custom-environments`), { slug: params.name });
      return { ref: {}, outcome: succeeded(`Vercel created the environment ${made?.slug ?? params.name}.`) };
    }
    if (action === "env.remove") {
      await api(url(t, `/v9/projects/${id}/custom-environments/${enc(params.environmentId)}`), { method: "DELETE" });
      return { ref: {}, outcome: succeeded("Vercel deleted the environment.") };
    }
    if (action === "rollback") {
      await post(url(t, `/v1/projects/${id}/rollback/${enc(params.deploymentId)}`));
      return { ref: { deploymentId: params.deploymentId } };
    }
    const p = await project(t, api);
    const source = action === "redeploy" ? { deploymentId: p.targets?.production?.id }
      : { gitSource: { type: "github", repoId: p.link.repoId, ref: p.link.productionBranch } };
    const made = await post(url(t, "/v13/deployments", "forceNew=1"), { name: p.name, project: p.id, target: "production", ...source });
    return { ref: { deploymentId: made.id } };
  },

  async check(t, api, action, ref) {
    if (action === "suspend" || action === "resume") {
      const paused = !!(await project(t, api)).paused;
      if (paused === (action === "suspend")) return succeeded(paused ? "Vercel reports the project is paused." : "Vercel reports the project is no longer paused.");
      return pending("Waiting for Vercel to apply it.");
    }
    if (action === "rollback") {
      const last = (await project(t, api)).lastAliasRequest;
      if (last?.toDeploymentId !== ref.deploymentId) return pending("Waiting for Vercel to start the rollback.");
      if (last.jobStatus === "succeeded") return succeeded("Vercel reports the rollback succeeded.");
      return last.jobStatus === "failed" || last.jobStatus === "skipped" ? failed(`Vercel reports the rollback ${last.jobStatus}.`) : pending("Vercel is moving the domains.");
    }
    const d = await api<any>(url(t, `/v13/deployments/${enc(ref.deploymentId)}`));
    const state = String(d.readyState ?? "");
    if (state === "READY") return succeeded("Vercel reports the deployment is ready.");
    return state === "ERROR" || state === "CANCELED" ? failed(`Vercel reports: ${state.toLowerCase()}. ${d.errorMessage ?? ""}`.trim()) : pending(`Vercel reports: ${state.toLowerCase() || "queued"}.`);
  },
};
