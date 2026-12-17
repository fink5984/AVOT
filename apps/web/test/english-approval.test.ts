import { describe, expect, it } from "vitest";
import { lotTextHash } from "@/server/services/lot-approval-state";

const lot = { title: "כותרת", description: "תיאור", headlineEn: null, descriptionEn: null, compositionVersion: 1 };

describe("one approval for both languages", () => {
  it("an approval made without English stays valid", () => {
    expect(lotTextHash({ ...lot, headlineEn: "", descriptionEn: null })).toBe(lotTextHash(lot));
  });
  it("any change of the English ends a combined lot's approval", () => {
    const approved = lotTextHash({ ...lot, headlineEn: "Title" });
    expect(approved).not.toBe(lotTextHash(lot));
    expect(lotTextHash({ ...lot, headlineEn: "Title", descriptionEn: "Text" })).not.toBe(approved);
  });
});
