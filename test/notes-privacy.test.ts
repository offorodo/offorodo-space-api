import { describe, expect, it } from "vitest";
import { withoutNote } from "../src/index";

describe("deleting a note", () => {
  it("removes its public copy from the live page and the draft, and nothing else", () => {
    const sections = [{ id: "note_fil_a" }, { id: "post_1" }];
    expect(withoutNote({ title: "t", sections, draft: { sections } }, "fil_a")).toEqual({ title: "t", sections: [{ id: "post_1" }], draft: { sections: [{ id: "post_1" }] } });
  });
});
