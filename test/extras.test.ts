import { describe, expect, it } from "vitest";
import { parseExtras } from "../src/index";

describe("homepage extras", () => {
  it("keeps what is valid and caps the rest", () => {
    const out = parseExtras({ now: " reading ", email: "not an email", interests: ["ink", "", 4], timeline: [{ title: "Began", when: "2026" }, { when: "no title" }], extra: "x" });
    expect(out).toMatchObject({ now: "reading", email: "", interests: ["ink"] });
    expect(out.timeline).toHaveLength(1);
    expect(out).not.toHaveProperty("extra");
    expect(parseExtras({ quote: "q".repeat(900) }).quote).toHaveLength(400);
  });
});
