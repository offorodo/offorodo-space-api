/** https://docs.deplexo.com/reference/user-api/: apps can be started, stopped and redeployed. */
import { DEPLEXO_API, deplexoStatus, unwrap } from "../providers/deplexo";
import { accepted, pending, succeeded, type Action, type Api, type Operator, type Sent, type Target } from "./types";

const path = (t: Target) => `${DEPLEXO_API}/apps/${encodeURIComponent(t.resource.id)}`;
const state = async (t: Target, api: Api) => String(unwrap(await api<any>(path(t))).status ?? "");

export const deplexoOperator: Operator = {
  async capabilities(t, api) {
    const now = await state(t, api);
    const stopped = deplexoStatus(now) === "suspended";
    const actions: Action[] = stopped
      ? [{ id: "resume", label: "Start app", risk: "disruptive", effect: "Starts the stopped app without rebuilding it." }]
      : [
        { id: "suspend", label: "Stop app", risk: "destructive", effect: "The app stops serving requests until it is started again." },
        { id: "restart", label: "Restart", risk: "disruptive", effect: "Redeploys the app, reusing the cached image if nothing changed." },
        { id: "redeploy", label: "Rebuild", risk: "disruptive", effect: "Builds the app again and deploys it." },
      ];
    return { health: now || "Not reported", actions, notes: ["The API key needs the matching app:start, app:stop or app:restart scope."] };
  },

  checkable: (action) => action === "suspend" || action === "resume",

  async run(t, api, action): Promise<Sent> {
    const post = (route: string, body: unknown = {}) => api(`${path(t)}/${route}`, { method: "POST", body });
    if (action === "suspend") await post("stop");
    else if (action === "resume") await post("start");
    else {
      await post("restart", action === "redeploy" ? { rebuild: true } : {});
      return { ref: {}, outcome: accepted("Deplexo accepted the request. Follow the deployment in its dashboard.") };
    }
    return { ref: {} };
  },

  async check(t, api, action) {
    const now = await state(t, api);
    // "stopping" is still in progress.
    const done = action === "suspend" ? now.toLowerCase() === "stopped" : deplexoStatus(now) === "live";
    return done ? succeeded(`Deplexo reports the app is ${now.toLowerCase()}.`) : pending(`Deplexo reports: ${now.toLowerCase() || "no status"}.`);
  },
};
