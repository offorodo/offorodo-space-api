import { describe, expect, it } from "vitest";
import worker from "../src/index";

const env = { DB: { prepare: () => ({ first: async () => ({ ok: 1 }) }) } } as never;

describe("Offorodo Space API", () => {
  it("returns a health response", async () => {
    const response = await worker.fetch(new Request("https://api.example.test/health"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, service: "offorodo-space-api", version: "v1" });
  });

  it("reports database connectivity", async () => {
    const response = await worker.fetch(new Request("https://api.example.test/api/v1/status"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, database: "connected" });
  });

  it("returns a JSON 404 for unknown routes", async () => {
    const response = await worker.fetch(new Request("https://api.example.test/missing"), env);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("does not reflect an untrusted CORS origin", async () => {
    const response = await worker.fetch(new Request("https://api.example.test/health", {
      headers: { Origin: "https://attacker.example" },
    }), env);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});
