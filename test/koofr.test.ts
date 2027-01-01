import { afterEach, describe, expect, it, vi } from "vitest";
import { libraryRoutes } from "../src/library";

const row = { pathname: "koofr/00000000-0000-0000-0000-000000000000.pdf", name: "a.pdf", mime: "application/pdf", published: 0, deleted_at: null, show_from: null, user_id: "u1" };
const env = (found: object): any => ({ KOOFR_USER: "u", KOOFR_APP_PASSWORD: "p", DB: { prepare: () => ({ bind: () => ({ first: async () => found }) }) } });
const get = (found: object) => { const url = new URL("https://x.test/api/v1/library/f1/content"); return libraryRoutes(new Request(url), env(found), url); };
afterEach(() => vi.unstubAllGlobals());

describe("Koofr content", () => {
  it("hides a private file from visitors without asking Koofr", async () => {
    const fetched = vi.fn(); vi.stubGlobal("fetch", fetched);
    expect((await get(row))!.status).toBe(404);
    expect(fetched).not.toHaveBeenCalled();
  });
  it("streams a published file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bytes")));
    const res = (await get({ ...row, published: 1 }))!;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("bytes");
  });
});
