import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../contract/${path}`, import.meta.url), "utf8"));
const spec = read("openapi.json");
const ajv = new Ajv2020({ strict: false, validateFormats: false });
ajv.addSchema(spec, "spec");
const validator = (name: string) => ajv.getSchema(`spec#/components/schemas/${name}`)!;

describe("contract", () => {
  it.each(readdirSync(new URL("../contract/fixtures", import.meta.url)))("fixture %s matches its schema", (file) => {
    const { schema, body } = read(`fixtures/${file}`);
    const validate = validator(schema);
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  });

  it("compiles every schema", () => {
    for (const name of Object.keys(spec.components.schemas)) expect(validator(name)).toBeTypeOf("function");
  });

  it("rejects the old upper-case error codes", () => {
    expect(validator("Error")({ error: { code: "LEASE_LOST", message: "x" } })).toBe(false);
  });

  it("matches the implemented error responses", async () => {
    for (const path of ["/api/v1/anything", "/missing"]) {
      const response = await worker.fetch(new Request(`https://api.example.test${path}`), {} as never);
      expect(validator("Error")(await response.json())).toBe(true);
    }
  });
});
