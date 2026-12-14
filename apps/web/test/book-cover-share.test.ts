import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { sharesBookCover } from "@/server/services/designs";

const lot = (shortDescription: string | null, description: string | null) => ({ shortDescription, description, item: { catalogHeadline: "כותרת", catalogDescription: "שורה ראשונה\n\nשורה שניה" }, catalog: { auctionHouse: { slug: "avot" } } });

describe("a lot's cover is its book's", () => {
  it("blank lines and spaces are not a text of its own", () => {
    expect(sharesBookCover(lot("כותרת ", "שורה ראשונה\n\n\n\nשורה שניה\n"), 1)).toBe(true);
  });
  it("changed words are", () => {
    expect(sharesBookCover(lot("כותרת", "שורה ראשונה\n\nשורה אחרת"), 1)).toBe(false);
  });
});
