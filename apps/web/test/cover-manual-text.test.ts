import { describe, expect, it } from "vitest";
import { keepManual, manualAfterEdit, verifyCopy } from "@/server/design/content";
import { emptyCopy } from "@/server/design/types";

const headline = 'סאטמאר - תולדות אהרן!! טיוטת מכתב ברכה מאת כ"ק אדמו"ר מתולדות אהרן';
const description = 'טיוטת מכתב ברכה מאת כ"ק אדמו"ר מתולדות אהרן אל כ"ק אדמו"ר מסאטמאר, לרגל מעמד סיום הש"ס בקרב קהילת סאטמאר.';
const text = { headline, description };

describe("what a person writes on the cover text stays", () => {
  const ai = { ...emptyCopy('מהאדמו"ר מ"תולדות אהרן" אל האדמו"ר "מסאטמאר"'), titleEn: "The Toldos Aharon Rebbe", authorHe: 'לסיום הש"ס', yearEn: "[2025]" };

  it("the AI's own proposal that the approved text does not support is left out, with the English that went with it", () => {
    const v = verifyCopy(ai, text);
    expect(v.copy.titleHe).not.toBe(ai.titleHe);
    expect(v.copy.titleEn).toBeNull();
    expect(v.copy.yearEn).toBeNull();
  });

  it("a name written by hand is shown as written, and its English is not taken away", () => {
    const edited = { ...ai, titleHe: "סאטמאר: ברכה לסיום הש״ס", titleEn: "Satmar: a blessing for the Siyum", manual: ["titleHe", "titleEn"] };
    const v = verifyCopy(edited, text);
    expect(v.copy.titleHe).toBe("סאטמאר: ברכה לסיום הש״ס");
    expect(v.copy.titleEn).toBe("Satmar: a blessing for the Siyum");
    expect(v.issues.filter((i) => i.field.startsWith("title"))).toEqual([]);
  });

  it("an English line written by hand stays even when the Hebrew beside it is the verified one", () => {
    const v = verifyCopy({ ...emptyCopy("סאטמאר - תולדות אהרן"), titleEn: "Satmar and Toldos Aharon", manual: ["titleEn"] }, text);
    expect(v.copy.titleEn).toBe("Satmar and Toldos Aharon");
  });

  it("years, place, author, hook, background, badges, details and captions written by hand are kept", () => {
    const edited = {
      ...emptyCopy("סאטמאר"),
      authorHe: "הרב כהן",
      placeHe: "ירושלים",
      yearHe: 'תשפ"ה',
      yearEn: "2025",
      hookHe: "מסמך נדיר",
      aboutHe: "רקע שנכתב ידנית.",
      badges: ["RARE" as const],
      points: [{ he: "פרט ידני", quote: null }],
      captions: { k1: { he: "חותמת", en: null, quote: null } },
      manual: ["authorHe", "placeHe", "yearHe", "yearEn", "hookHe", "aboutHe", "badges", "points", "captions"],
    };
    const c = verifyCopy(edited, text).copy;
    expect([c.authorHe, c.placeHe, c.yearHe, c.yearEn, c.hookHe, c.aboutHe]).toEqual(["הרב כהן", "ירושלים", 'תשפ"ה', "2025", "מסמך נדיר", "רקע שנכתב ידנית."]);
    expect(c.badges).toEqual(["RARE"]);
    expect(c.points).toHaveLength(1);
    expect(c.captions.k1?.he).toBe("חותמת");
  });

  it("only the fields a person changed become hand-written; clearing one gives it back to the text", () => {
    const before = { ...emptyCopy("סאטמאר"), titleEn: "Old", authorHe: "אחר", manual: ["authorHe"] };
    const after = { ...before, titleEn: "New", authorHe: "" };
    expect(manualAfterEdit(before, after).sort()).toEqual(["titleEn"]);
    expect(manualAfterEdit(before, before)).toEqual(["authorHe"]);
  });

  it("a copy the AI writes again keeps the hand-written fields", () => {
    const previous = { ...emptyCopy("ידני"), titleEn: "By hand", manual: ["titleHe", "titleEn"] };
    const next = { ...emptyCopy("חדש מה-AI"), titleEn: "From the AI", placeHe: "זולקווא" };
    const kept = keepManual(previous, next);
    expect([kept.titleHe, kept.titleEn, kept.placeHe]).toEqual(["ידני", "By hand", "זולקווא"]);
    expect(keepManual(null, next)).toBe(next);
  });
});
