import { describe, expect, it } from "vitest";
import { rankLeads } from "@/server/ai/cover-lead";
import { PROSE_WORDS, repeatsLine, verifyCopy, wordsSupported } from "@/server/design/content";
import { emptyCopy } from "@/server/design/types";

describe("the big words of a cover", () => {
  it("what draws the eye comes first, and of each kind the best before a second of it", () => {
    const ranked = rankLeads([
      { he: "מכתב המלצה", kind: "historical_document" },
      { he: "שורות בכתב ידו", kind: "handwriting" },
      { he: "חתימת יד קדשו", kind: "signature" },
      { he: "הסכמה בכתב ידו", kind: "handwriting" },
    ]);
    expect(ranked.map((l) => l.he)).toEqual(["חתימת יד קדשו", "שורות בכתב ידו", "מכתב המלצה", "הסכמה בכתב ידו"]);
  });

  it("the AI's own score decides first, a second of the same kind waits for the other kinds", () => {
    const ranked = rankLeads([
      { he: "נמכר ב־100,000 דולר", kind: "price_or_record", score: 8 },
      { he: "מהספרים היקרים ביותר", kind: "price_or_record", score: 8 },
      { he: "ראשון, שאלוניקי רפ״ב", kind: "first_edition", score: 9 },
      { he: "דף בודד", kind: "other", score: 6 },
    ]);
    expect(ranked.map((l) => l.he)).toEqual(["ראשון, שאלוניקי רפ״ב", "נמכר ב־100,000 דולר", "דף בודד", "מהספרים היקרים ביותר"]);
  });

  it("a prefix and a hyphen before a number do not make a stated fact unsupported", () => {
    expect(wordsSupported("דף בודד מתוך מן הספרים העבריים היקרים ביותר ונמכר באזור ה100,000 דולר", "מהספרים העבריים היקרים ביותר", PROSE_WORDS)).toBe(true);
    expect(wordsSupported("דף בודד מתוך מן הספרים העבריים היקרים ביותר ונמכר באזור ה100,000 דולר", "נמכר באזור ה-100,000 דולר", PROSE_WORDS)).toBe(true);
    expect(wordsSupported("נמכר באזור ה100,000 דולר", "נמכר באזור 900,000 דולר", PROSE_WORDS)).toBe(false);
  });

  it("words that only say again another line of the cover are caught", () => {
    expect(repeatsLine("האדמו״ר מתולדות אהרן", ["רבי אברהם יצחק קאהן האדמו״ר מתולדות אהרן"])).toBe(true);
    expect(repeatsLine("חתימת יד קדשו", ["רבי אברהם יצחק קאהן", "מכתב המלצה"])).toBe(false);
    expect(repeatsLine("", ["משהו"])).toBe(false);
  });

  it("a lead is shown only when the approved text has its words and the name does not already say it; one a person wrote is kept", () => {
    const text = { headline: "מכתב המלצה בחתימות האדמו״ר מתולדות אהרן", description: "מכתב המלצה. חתימת יד קדשו בעצם כתב ידו." };
    const base = { ...emptyCopy("מכתב המלצה"), leadEn: "x" };
    expect(verifyCopy({ ...base, leadHe: "חתימת יד קדשו" }, text).copy.leadHe).toBe("חתימת יד קדשו");
    expect(verifyCopy({ ...base, leadHe: "מכתב המלצה" }, text).copy.leadHe).toBeNull(); // repeats the name
    expect(verifyCopy({ ...base, leadHe: "דבר שלא נכתב" }, text).copy.leadHe).toBeNull();
    expect(verifyCopy({ ...base, leadHe: "דבר שלא נכתב", manual: ["leadHe"] }, text).copy.leadHe).toBe("דבר שלא נכתב");
  });
});
