import { describe, expect, it } from "vitest";
import { diffRows, diffText, piecesText, sameFormattedText, type DiffPiece } from "@/lib/text-diff";

const txt = (p: DiffPiece) => p.segs.map((s) => s.t).join("");
const of = (pieces: DiffPiece[], kind: DiffPiece["kind"]) => pieces.filter((p) => p.kind === kind).map(txt);

/** every diff must spell both texts exactly */
function check(a: string, b: string, aSegs?: Parameters<typeof diffText>[1], bSegs?: Parameters<typeof diffText>[3]) {
  const d = diffText(a, aSegs, b, bSegs);
  expect(piecesText(d.pieces, "old")).toBe(a);
  expect(piecesText(d.pieces, "new")).toBe(b);
  return d;
}

describe("consignor change diff (word level, Hebrew)", () => {
  it("headline example from the spec: the old ending struck out, the new one added, the common start untouched", () => {
    const d = check("ספר נועם אלימלך - דפוס ישן", "ספר נועם אלימלך - מהדורה ראשונה, דפוס לבוב");
    expect(of(d.pieces, "eq").join("")).toBe("ספר נועם אלימלך - ");
    expect(of(d.pieces, "del")).toEqual(["דפוס ישן"]);
    expect(of(d.pieces, "ins")).toEqual(["מהדורה ראשונה, דפוס לבוב"]);
    expect(d.changeCount).toBe(1);
  });

  it("description example from the spec: the shared sentence is plain, only the replaced words are marked", () => {
    const d = check("עותק של הספר, דפוס לבוב. בעמוד השער מופיע רישום בעלות.", "עותק של הספר, דפוס לבוב. בעמוד השער מופיעה חתימה בכתב יד המחבר.");
    expect(d.pieces[0]!.kind).toBe("eq");
    expect(txt(d.pieces[0]!)).toBe("עותק של הספר, דפוס לבוב. בעמוד השער ");
    expect(of(d.pieces, "del").join(" ")).toContain("רישום בעלות");
    expect(of(d.pieces, "ins").join(" ")).toContain("חתימה בכתב יד המחבר");
    expect(of(d.pieces, "del").join(" ")).not.toContain("לבוב");
    expect(txt(d.pieces[d.pieces.length - 1]!)).toBe(".");
  });

  it("a short sentence added inside a long paragraph marks only that sentence", () => {
    const para = Array.from({ length: 120 }, (_, i) => `מילה${i}`).join(" ");
    const a = `${para}. סוף הפסקה.`;
    const b = `${para}. נוסף משפט קצר כאן. סוף הפסקה.`;
    const d = check(a, b);
    expect(of(d.pieces, "del")).toEqual([]);
    expect(of(d.pieces, "ins").join("")).toBe("נוסף משפט קצר כאן. ");
    expect(d.wordsAdded).toBe(4);
    expect(d.wordsRemoved).toBe(0);
  });

  it("one word changed in a very long text stays one small change (no mass delete / insert)", () => {
    const lines = Array.from({ length: 900 }, (_, i) => `שורה מספר ${i} של תיאור ארוך מאוד עם פרטים ביבליוגרפיים.`);
    const a = lines.join("\n");
    const changed = [...lines];
    changed[450] = "שורה מספר 450 של תיאור קצר מאוד עם פרטים ביבליוגרפיים.";
    const d = check(a, changed.join("\n"));
    expect(d.changeCount).toBe(1);
    expect(of(d.pieces, "del")).toEqual(["ארוך"]);
    expect(of(d.pieces, "ins")).toEqual(["קצר"]);
  });

  it("Hebrew abbreviations and punctuation: תשע״ה stays one word, a comma change is just the comma", () => {
    const d1 = check("נדפס בשנת תשע״ה בלבוב", "נדפס בשנת תשע״ו בלבוב");
    expect(of(d1.pieces, "del")).toEqual(["תשע״ה"]);
    expect(of(d1.pieces, "ins")).toEqual(["תשע״ו"]);
    const d2 = check("ספר יפה, נדיר", "ספר יפה; נדיר");
    expect(of(d2.pieces, "del")).toEqual([","]);
    expect(of(d2.pieces, "ins")).toEqual([";"]);
  });

  it("niqqud belongs to its letter: a pointed word differs from the unpointed one as a whole word", () => {
    const d = check("ספר שָׁלוֹם ישן", "ספר שלום ישן");
    expect(of(d.pieces, "del")).toEqual(["שָׁלוֹם"]);
    expect(of(d.pieces, "ins")).toEqual(["שלום"]);
  });

  it("line breaks: a new paragraph is an insertion, the rows view folds unchanged lines", () => {
    const a = "פסקה ראשונה.\n\nפסקה שנייה.\n\nפסקה שלישית.";
    const b = "פסקה ראשונה.\n\nפסקה שנייה.\n\nפסקה חדשה באמצע.\n\nפסקה שלישית.";
    const d = check(a, b);
    expect(of(d.pieces, "del")).toEqual([]);
    expect(of(d.pieces, "ins").join("")).toContain("פסקה חדשה באמצע.");
    const rows = diffRows(d);
    expect(rows.filter((r) => r.changed).length).toBeGreaterThanOrEqual(1);
    expect(rows.filter((r) => !r.changed).length).toBeGreaterThanOrEqual(3);
  });

  it("bold added to existing words is a formatting change, never a delete + insert", () => {
    const text = "עותק עם חתימת המחבר בשער.";
    const d = check(text, text, null, [{ t: "עותק עם " }, { t: "חתימת המחבר", b: true }, { t: " בשער." }]);
    expect(of(d.pieces, "del")).toEqual([]);
    expect(of(d.pieces, "ins")).toEqual([]);
    const fmt = d.pieces.filter((p) => p.kind === "fmt");
    expect(fmt.map(txt).join("")).toBe("חתימת המחבר");
    expect(fmt[0]!.note).toBe("נוספה הדגשה");
    expect(d.formatChanges).toBe(1);
    expect(d.changed).toBe(true);
  });

  it("bold removed and underline added are described", () => {
    const text = "שתי מילים";
    const d = check(text, text, [{ t: "שתי", b: true }, { t: " מילים" }], [{ t: "שתי" }, { t: " " }, { t: "מילים", u: true }]);
    expect(d.pieces.filter((p) => p.kind === "fmt").map((p) => p.note)).toEqual(["הוסרה הדגשה", "נוסף קו תחתון"]);
  });

  it("identical texts: no change; empty → text: all inserted", () => {
    expect(check("אותו טקסט", "אותו טקסט").changed).toBe(false);
    const d = check("", "טקסט חדש");
    expect(of(d.pieces, "ins")).toEqual(["טקסט חדש"]);
    const e = check("טקסט ישן", "");
    expect(of(e.pieces, "del")).toEqual(["טקסט ישן"]);
  });

  it("deleted words keep their OLD formatting, inserted words their NEW formatting", () => {
    const d = check("א ב ג", "א ד ג", [{ t: "א " }, { t: "ב", b: true }, { t: " ג" }], [{ t: "א " }, { t: "ד", u: true }, { t: " ג" }]);
    expect(d.pieces.find((p) => p.kind === "del")!.segs).toEqual([{ t: "ב", b: true }]);
    expect(d.pieces.find((p) => p.kind === "ins")!.segs).toEqual([{ t: "ד", u: true }]);
  });

  it("sameFormattedText compares the words and their styles", () => {
    expect(sameFormattedText("א ב", null, "א ב", [{ t: "א ב" }])).toBe(true);
    expect(sameFormattedText("א ב", null, "א ב", [{ t: "א", b: true }, { t: " ב" }])).toBe(false);
    expect(sameFormattedText(null, null, "", null)).toBe(true);
  });
});
