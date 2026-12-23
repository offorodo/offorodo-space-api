/** Railway public GraphQL API (docs.railway.com/integrations/api/manage-deployments). */
import { accepted, failed, pending, succeeded, when, type Action, type Api, type Operator, type Sent, type Outcome, type Target } from "./types";

const API = "https://backboard.railway.com/graphql/v2";
async function gql(api: Api, query: string, variables: object) {
  const body = await api<any>(API, { method: "POST", body: { query, variables } });
  if (body?.errors?.length || !body?.data) throw new Error(String(body?.errors?.[0]?.message ?? "Railway returned no data.").slice(0, 300));
  return body.data;
}
const DEPLOYMENT = "id status createdAt canRedeploy canRollback deploymentStopped meta";
const STATE = `query($serviceId: String!, $environmentId: String!) {
  serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { latestDeployment { ${DEPLOYMENT} } }
  deployments(first: 15, input: { serviceId: $serviceId, environmentId: $environmentId }) { edges { node { ${DEPLOYMENT} } } } }`;
const RUNNING = ["SUCCESS", "CRASHED", "SLEEPING"];

/** Resource ids are "service:environment". */
const ids = (t: Target) => { const [serviceId, environmentId] = t.resource.id.split(":"); return { serviceId, environmentId }; };
const state = async (api: Api, t: Target) => {
  const data = await gql(api, STATE, ids(t));
  return { latest: data.serviceInstance?.latestDeployment ?? null, history: (data.deployments?.edges ?? []).map((e: any) => e.node) };
};
const label = (d: any) => [d.meta?.commitMessage?.split("\n")[0]?.slice(0, 60), d.meta?.commitHash?.slice(0, 7), when(d.createdAt)].filter(Boolean).join(", ");

function outcome(d: any): Outcome {
  if (!d) return pending("Waiting for Railway to list the deployment.");
  const status = String(d.status).toLowerCase();
  if (d.status === "SUCCESS" || d.status === "SLEEPING") return succeeded("Railway reports the deployment succeeded.");
  return ["FAILED", "CRASHED", "REMOVED", "SKIPPED"].includes(d.status) ? failed(`Railway reports: ${status}.`) : pending(`Railway reports: ${status}.`);
}

export const railwayOperator: Operator = {
  async capabilities(t, api) {
    const { environmentId } = ids(t);
    if (t.resource.group !== "service" || !environmentId) return { health: t.resource.detail, actions: [], notes: ["Railway's API offers no lifecycle controls for this resource."] };
    const { latest, history } = await state(api, t);
    const stopped = !!latest?.deploymentStopped;
    const running = !!latest && !stopped && RUNNING.includes(latest.status);
    const actions: Action[] = [{ id: "deploy", label: "Deploy", risk: "disruptive", effect: "Deploys the service from its configured source." }];
    if (latest?.canRedeploy) actions.push(stopped || latest.status === "REMOVED"
      ? { id: "start", label: "Start", risk: "disruptive", effect: "Redeploys the stopped deployment." }
      : { id: "redeploy", label: "Redeploy", risk: "disruptive", effect: "Deploys the latest deployment again." });
    if (running) actions.push(
      { id: "restart", label: "Restart", risk: "disruptive", effect: "Restarts the running deployment without rebuilding." },
      { id: "stop", label: "Stop", risk: "destructive", effect: "Stops the running deployment. The service goes offline." });
    const earlier = history.filter((d: any) => d.canRollback && d.id !== latest?.id).slice(0, 10);
    if (earlier.length) actions.push({ id: "rollback", label: "Roll back", risk: "destructive", effect: "Replaces the current deployment with an earlier one, including its variables.",
      params: [{ name: "deploymentId", label: "Deployment to return to", options: earlier.map((d: any) => ({ value: d.id, label: label(d) })) }] });
    if (t.resource.projectId) {
      actions.push({ id: "env.create", label: "Create environment", risk: "disruptive", effect: `Adds an environment to the project ${t.resource.project}.`, params: [{ name: "name", label: "New environment name" }] });
      if (t.resource.environment && t.resource.environment !== environmentId && !/^prod/i.test(t.resource.environment)) actions.push({ id: "env.delete", label: "Delete this environment", risk: "destructive",
        effect: `Deletes the environment ${t.resource.environment} and every deployment and variable in it, for all services in ${t.resource.project}.` });
    }
    return { health: stopped ? "Stopped" : latest ? `Latest deployment: ${String(latest.status).toLowerCase()}` : "No deployment", actions,
      notes: ["Railway has no suspend or resume in its API."] };
  },

  checkable: (action) => action === "stop",

  async run(t, api, action, params): Promise<Sent> {
    const { serviceId, environmentId } = ids(t);
    const { latest } = await state(api, t);
    const mutate = (query: string, variables: object) => gql(api, query, variables);
    if (action === "env.create") {
      const data = await mutate("mutation($input: EnvironmentCreateInput!) { environmentCreate(input: $input) { id name } }", { input: { projectId: t.resource.projectId, name: params.name } });
      return { ref: {}, outcome: succeeded(`Railway created the environment ${data.environmentCreate.name}.`) };
    }
    if (action === "env.delete") {
      const data = await mutate("mutation($id: String!) { environmentDelete(id: $id) }", { id: environmentId });
      return { ref: {}, outcome: data.environmentDelete ? succeeded("Railway deleted the environment.") : failed("Railway did not delete the environment.") };
    }
    if (action === "deploy") {
      const data = await mutate("mutation($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }", { serviceId, environmentId });
      return { ref: { deploymentId: data.serviceInstanceDeployV2 } };
    }
    if (action === "redeploy" || action === "start") {
      const data = await mutate("mutation($id: String!) { deploymentRedeploy(id: $id) { id } }", { id: latest?.id });
      return { ref: { deploymentId: data.deploymentRedeploy.id } };
    }
    if (action === "restart") {
      const data = await mutate("mutation($id: String!) { deploymentRestart(id: $id) }", { id: latest?.id });
      return { ref: {}, outcome: data.deploymentRestart ? accepted("Railway accepted the restart. Its API doesn't report when a restart finishes.") : failed("Railway refused the restart.") };
    }
    if (action === "stop") {
      const data = await mutate("mutation($id: String!) { deploymentStop(id: $id) }", { id: latest?.id });
      return data.deploymentStop ? { ref: { deploymentId: latest.id } } : { ref: {}, outcome: failed("Railway refused to stop the deployment.") };
    }
    const data = await mutate("mutation($id: String!) { deploymentRollback(id: $id) }", { id: params.deploymentId });
    // Rollback returns no id: the result is whatever replaces the current deployment.
    return data.deploymentRollback ? { ref: { previous: latest?.id ?? "" } } : { ref: {}, outcome: failed("Railway refused the rollback.") };
  },

  async check(t, api, action, ref) {
    if (action === "rollback") {
      const { latest } = await state(api, t);
      return !latest || latest.id === ref.previous ? pending("Waiting for Railway to start the rollback.") : outcome(latest);
    }
    // A timed-out stop has no recorded deployment, so read the latest one.
    const d = ref.deploymentId ? (await gql(api, `query($id: String!) { deployment(id: $id) { ${DEPLOYMENT} } }`, { id: ref.deploymentId })).deployment : (await state(api, t)).latest;
    if (action === "stop") return d?.deploymentStopped || d?.status === "REMOVED" ? succeeded("Railway reports the deployment is stopped.")
      : pending("Railway accepted the request but doesn't report it stopped yet.");
    return outcome(d);
  },
};
