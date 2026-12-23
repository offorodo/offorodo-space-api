/** https://developers.cloudflare.com/api: Pages deployments and Workers deployments. */
import { failed, pending, succeeded, when, type Action, type Api, type Operator, type Sent, type Target } from "./types";

const API = "https://api.cloudflare.com/client/v4";
const enc = encodeURIComponent;
/** Resource ids are "group:account:name". */
const parts = (t: Target) => { const [, account, ...rest] = t.resource.id.split(":"); return { account, name: rest.join(":") }; };
const base = (t: Target) => {
  const { account, name } = parts(t);
  return t.resource.group === "pages" ? `${API}/accounts/${enc(account)}/pages/projects/${enc(name)}` : `${API}/accounts/${enc(account)}/workers/scripts/${enc(name)}`;
};
const result = async (api: Api, url: string, init?: { method?: string; body?: unknown }) => {
  const body = await api<any>(url, init);
  if (!body?.success) throw new Error(String(body?.errors?.[0]?.message ?? "Cloudflare did not report success.").slice(0, 300));
  return body.result;
};
const label = (d: any) => [d.deployment_trigger?.metadata?.commit_message?.split("\n")[0]?.slice(0, 60), d.short_id, when(d.created_on)].filter(Boolean).join(", ");

export const cloudflareOperator: Operator = {
  async capabilities(t, api) {
    const actions: Action[] = [];
    if (t.resource.group === "worker") {
      const deployments: any[] = (await result(api, `${base(t)}/deployments`)).deployments ?? [];
      const current = deployments[0]?.versions?.find((v: any) => v.percentage === 100)?.version_id;
      // One entry per earlier version that once took all traffic.
      const earlier = new Map<string, string>();
      for (const d of deployments.slice(1)) {
        const v = d.versions?.length === 1 ? d.versions[0] : null;
        if (v && v.version_id !== current && !earlier.has(v.version_id)) earlier.set(v.version_id, `${v.version_id.slice(0, 8)}, deployed ${when(d.created_on)}`);
      }
      if (earlier.size) actions.push({ id: "rollback", label: "Roll back", risk: "destructive",
        effect: "Sends all traffic to an earlier version. Bindings and stored data are not rolled back.",
        params: [{ name: "versionId", label: "Version to return to", options: [...earlier].slice(0, 10).map(([value, text]) => ({ value, label: text })) }] });
      return { health: deployments[0] ? `Deployed ${when(deployments[0].created_on)}` : "No deployment", actions,
        notes: ["Workers can't be started, stopped or restarted. New code is deployed from your repository or Wrangler."] };
    }
    if (t.resource.group !== "pages") return { health: t.resource.detail, actions, notes: ["Cloudflare has no lifecycle operations for this resource type."] };
    const [project, list] = await Promise.all([result(api, base(t)), result(api, `${base(t)}/deployments?env=production`)]);
    const latest = list[0], notes = ["Pages projects can't be started, stopped or restarted."];
    if (project.source) actions.push({ id: "deploy", label: "Deploy latest", risk: "disruptive", effect: "Builds the production branch and deploys it." });
    else notes.push("This project uses direct upload, so a new deployment needs its files uploaded.");
    if (latest && project.source) actions.push({ id: "redeploy", label: "Retry latest deployment", risk: "disruptive", effect: "Builds the latest production deployment again." });
    const earlier = list.filter((d: any) => d.id !== project.canonical_deployment?.id && d.latest_stage?.name === "deploy" && d.latest_stage.status === "success").slice(0, 10);
    if (earlier.length) actions.push({ id: "rollback", label: "Roll back", risk: "destructive", effect: "Points production at an earlier successful deployment.",
      params: [{ name: "deploymentId", label: "Deployment to return to", options: earlier.map((d: any) => ({ value: d.id, label: label(d) })) }] });
    return { health: latest?.latest_stage ? `${latest.latest_stage.name}: ${latest.latest_stage.status}` : "No deployment", actions, notes };
  },

  async run(t, api, action, params): Promise<Sent> {
    if (t.resource.group === "worker") {
      const made = await result(api, `${base(t)}/deployments`, { method: "POST", body: { strategy: "percentage", versions: [{ version_id: params.versionId, percentage: 100 }], annotations: { "workers/message": "Rollback from Offorodo Space" } } });
      return { ref: { deploymentId: made.id } };
    }
    if (action === "rollback") {
      await result(api, `${base(t)}/deployments/${enc(params.deploymentId)}/rollback`, { method: "POST" });
      return { ref: { rollbackTo: params.deploymentId } };
    }
    if (action === "redeploy") {
      const latest = (await result(api, `${base(t)}/deployments?env=production`))[0];
      if (!latest) throw new Error("There is no deployment to retry.");
      const made = await result(api, `${base(t)}/deployments/${enc(latest.id)}/retry`, { method: "POST" });
      return { ref: { deploymentId: made.id } };
    }
    const made = await result(api, `${base(t)}/deployments`, { method: "POST", body: new FormData() });
    return { ref: { deploymentId: made.id } };
  },

  async check(t, api, _action, ref) {
    if (t.resource.group === "worker") {
      const current = (await result(api, `${base(t)}/deployments`)).deployments?.[0];
      return current?.id === ref.deploymentId ? succeeded("Cloudflare reports the rollback is the active deployment.") : pending("Waiting for Cloudflare to activate it.");
    }
    if (ref.rollbackTo) {
      const project = await result(api, base(t));
      return project.canonical_deployment?.id === ref.rollbackTo ? succeeded("Cloudflare reports production is on that deployment.") : pending("Waiting for Cloudflare to switch production.");
    }
    const stage = (await result(api, `${base(t)}/deployments/${enc(ref.deploymentId)}`)).latest_stage;
    if (stage?.name === "deploy" && stage.status === "success") return succeeded("Cloudflare reports the deployment succeeded.");
    return stage?.status === "failure" || stage?.status === "canceled" ? failed(`Cloudflare reports: ${stage.name} ${stage.status}.`) : pending(`Cloudflare reports: ${stage?.name ?? "queued"} ${stage?.status ?? ""}`.trim() + ".");
  },
};
