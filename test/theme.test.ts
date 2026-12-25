import { describe, expect, it } from "vitest";
import { parseTheme, publicTheme } from "../src/theme";

const mine = { id: "custom-a", name: "Mine", base: "painted", css: ".hm{color:red}" };

describe("homepage theme", () => {
  it("serves only the active theme", () => {
    expect(publicTheme(parseTheme({ active: "custom-a", themes: [mine] })!)).toEqual({ base: "painted", css: mine.css });
    expect(publicTheme(parseTheme({ active: "classic", themes: [mine] })!)).toEqual({ base: "classic", css: "" });
  });
  it("accepts the paper cut layout", () => {
    expect(publicTheme(parseTheme({ active: "paper", themes: [] })!)).toEqual({ base: "paper", css: "" });
  });
  it("rejects unknown choices and markup", () => {
    expect(parseTheme({ active: "nope", themes: [] })).toBeNull();
    expect(parseTheme({ active: "classic", themes: [{ ...mine, css: "</style><script>" }] })).toBeNull();
  });
});
