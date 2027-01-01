/** The only Worker code that talks to Koofr (WebDAV). The credentials never leave the Worker. */
import type { Env } from "./index";

const ROOT = "https://app.koofr.net/dav/Koofr";
export const KOOFR = /^koofr\/[0-9a-f-]{36}(\.[a-z0-9]{1,8})?$/;
export const configured = (env: Env) => Boolean(env.KOOFR_USER && env.KOOFR_APP_PASSWORD);
const auth = (env: Env) => `Basic ${btoa(`${env.KOOFR_USER}:${env.KOOFR_APP_PASSWORD}`)}`;
const url = (pathname: string) => `${ROOT}/Offorodo/library/${pathname.slice("koofr/".length)}`;

export async function koofr(env: Env, method: string, pathname: string, init: { headers?: Record<string, string>; body?: BodyInit | null } = {}) {
  return fetch(url(pathname), { method, body: init.body, headers: { ...init.headers, authorization: auth(env) } });
}
/** WebDAV needs the parent folders first. 405 means the folder is already there. */
export async function ensureFolders(env: Env) {
  for (const folder of ["Offorodo", "Offorodo/library"]) {
    const res = await fetch(`${ROOT}/${folder}`, { method: "MKCOL", headers: { authorization: auth(env) } });
    if (!res.ok && res.status !== 405) throw new Error("koofr_folder");
  }
}
