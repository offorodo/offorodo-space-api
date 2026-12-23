import type { Api } from "./types";

/** `uncertain` means the provider may have acted even though the request failed. */
export class ProviderError extends Error {
  constructor(message: string, public status = 0, public uncertain = false) { super(message); }
}

export function client(token: string): Api {
  return async (url, init = {}) => {
    const method = init.method ?? "GET";
    const form = init.body instanceof FormData;
    // Railway reads and writes are both POSTs, so look at the document.
    const mutation = url.endsWith("/graphql/v2") ? String((init.body as { query?: string } | undefined)?.query ?? "").startsWith("mutation") : method !== "GET";
    let res: Response, text: string;
    try {
      res = await fetch(url, {
        method, signal: AbortSignal.timeout(mutation ? 20_000 : 8_000),
        headers: { authorization: `Bearer ${token}`, ...(init.body && !form ? { "content-type": "application/json" } : {}) },
        body: init.body === undefined ? undefined : form ? init.body as FormData : JSON.stringify(init.body),
      });
      text = await res.text();
    } catch {
      throw new ProviderError("The provider didn't answer in time.", 0, mutation);
    }
    let body: any = null;
    let unreadable = false;
    try { body = text ? JSON.parse(text) : null; } catch { unreadable = true; }
    if (!res.ok) {
      const said = body?.message ?? body?.error?.message ?? body?.errors?.[0]?.message;
      const retry = Number(res.headers.get("retry-after") ?? res.headers.get("ratelimit-reset"));
      const message = res.status === 429 ? `Rate limited by the provider.${retry > 0 && retry < 86_400 ? ` Try again in ${Math.ceil(retry)} seconds.` : " Try again shortly."}`
        : res.status === 401 ? "The provider rejected the key (401). Replace it."
        : res.status === 403 ? `The key or plan doesn't permit this (403).${said ? ` ${said}` : ""}`
        : `The provider returned ${res.status}.${said ? ` ${said}` : ""}`;
      throw new ProviderError(message.slice(0, 300), res.status, mutation && res.status >= 500);
    }
    // A change answered with something unreadable may or may not have happened.
    if (mutation && unreadable) throw new ProviderError("The provider's answer couldn't be read.", res.status, true);
    return body;
  };
}
