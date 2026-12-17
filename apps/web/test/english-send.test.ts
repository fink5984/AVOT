import { describe, expect, it } from "vitest";
import { mapLot, payloadHash, type SourceLot } from "@/server/bidspirit/mapper";

const source: SourceLot = { lotId: "l", lotNumber: 1, title: "כותרת", description: "תיאור", author: null, condition: null, price: "10", categoryName: null, tags: [], members: [{ itemId: "i", inventoryNumber: "1", title: "ס" }], images: [] };
const map = (s: SourceLot, headlineInDescription = true) => mapLot(s, { categoryIds: new Map(), headlineInDescription });
const english = { title: "Title", description: "A bold line", format: [{ t: "A " }, { t: "bold", b: true as const }, { t: " line" }] };

describe("the English goes to the platform's second language", () => {
  it("a lot without English is sent exactly as before", () => {
    expect(map({ ...source, english: null }).fields).not.toHaveProperty("secondLangDesc");
    expect(payloadHash(map({ ...source, english: null }))).toBe(payloadHash(map(source)));
  });
  it("is laid out like the Hebrew, with its bold", () => {
    expect(map({ ...source, english }).fields).toMatchObject({ secondLangName: "", secondLangDesc: "<b>Title</b> <br /><br />A <b>bold</b> line" });
    expect(map({ ...source, english }, false).fields).toMatchObject({ secondLangName: "Title", secondLangDesc: "A <b>bold</b> line" });
  });
  it("English that was cleared is cleared there too", () => {
    expect(map({ ...source, english: { title: "", description: "", format: null } }).fields).toMatchObject({ secondLangName: "", secondLangDesc: "" });
  });
});
