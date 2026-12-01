import { describe, expect, it } from "vitest";
import { diffText, piecesText, type DiffPiece } from "@/lib/text-diff";
import type { Segment } from "@/lib/rich-text";
import { COMPARE_LEGEND, changedExtraFields, changedMainFields, compareSides, fieldChanged, versionDescriptionSegs, type VersionTextState } from "@/lib/version-compare";

const txt = (p: DiffPiece) => p.segs.map((s) => s.t).join("");
const of = (pieces: DiffPiece[], kind: DiffPiece["kind"]) => pieces.filter((p) => p.kind === kind).map(txt);

const OLD = "ספר נדיר, דפוס לבוב, במצב טוב.";
const NOW = "ספר נדיר, מהדורה ראשונה, דפוס לבוב, במצב מצוין.";

const state = (values: VersionTextState["values"], descriptionSegs: VersionTextState["descriptionSegs"] = null, formatKnown = true): VersionTextState => ({ values, descriptionSegs, formatKnown });

describe("version history comparison direction", () => {
  it("the old version is the 'before' and the current details are the 'after' - the example of the spec", () => {
    const old = state({ catalogDescription: OLD });
    const now = state({ catalogDescription: NOW });
    const { before, after } = compareSides("catalogDescription", old, now);
    expect(before.text).toBe(OLD);
    expect(after.text).toBe(NOW);
    const d = diffText(before.text, before.segs, after.text, after.segs);
    // green (added since the old version, exists now): the edition and "מצוין"; red (was there, gone now): "טוב"
    const added = of(d.pieces, "ins").join(" ");
    const removed = of(d.pieces, "del").join(" ");
    expect(added).toContain("מהדורה ראשונה");
    expect(added).toContain("מצוין");
    expect(removed).toContain("טוב");
    expect(removed).not.toContain("מצוין");
    expect(added).not.toContain("טוב");
    // the two sides spell exactly the two versions
    expect(piecesText(d.pieces, "old")).toBe(OLD);
    expect(piecesText(d.pieces, "new")).toBe(NOW);
  });

  it("text that exists only now is never red, and text that exists only in the old version is never green", () => {
    const d = diffText("א ב ג", null, "א ג ד", null);
    expect(of(d.pieces, "del").join("")).toContain("ב");
    expect(of(d.pieces, "ins").join("")).toContain("ד");
    expect(of(d.pieces, "del").join("")).not.toContain("ד");
    expect(of(d.pieces, "ins").join("")).not.toContain("ב");
  });

  it("an extra field is counted only when it really changed, and the headline / description are not extras", () => {
    const old = state({ title: "ספר", author: "א", printYear: "תרפ״ה", catalogHeadline: "כותרת ישנה", catalogDescription: OLD });
    const now = state({ title: "ספר", author: "ב", printYear: "תרפ״ה", edition: "ראשונה", catalogHeadline: "כותרת חדשה", catalogDescription: NOW });
    expect(changedExtraFields(old, now).sort()).toEqual(["author", "edition"]);
    expect(changedMainFields(old, now)).toEqual(["catalogHeadline", "catalogDescription"]);
    expect(fieldChanged("title", old, now)).toBe(false);
  });

  it("an empty value and a missing value are the same", () => {
    expect(fieldChanged("subtitle", state({ subtitle: "" as unknown as null }), state({ subtitle: null }))).toBe(false);
  });

  it("a formatting-only change of the description counts as a change (the old version had a bold word)", () => {
    const old = state({ catalogDescription: "שלום עולם" }, [{ t: "שלום", b: true }, { t: " עולם" }] as Segment[]);
    const now = state({ catalogDescription: "שלום עולם" }, null);
    expect(fieldChanged("catalogDescription", old, now)).toBe(true);
    const { before, after } = compareSides("catalogDescription", old, now);
    const d = diffText(before.text, before.segs, after.text, after.segs);
    expect(d.formatChanges).toBe(1);
    expect(of(d.pieces, "ins")).toEqual([]);
    expect(of(d.pieces, "del")).toEqual([]);
  });

  it("a version whose formatting was never recorded shows no invented bold; the current formatting is borrowed only for the same text", () => {
    const bold: Segment[] = [{ t: "שלום", b: true }, { t: " עולם" }];
    const now = state({ catalogDescription: "שלום עולם" }, bold);
    const same = state({ catalogDescription: "שלום עולם" }, null, false);
    const other = state({ catalogDescription: "שלום לכולם" }, null, false);
    expect(versionDescriptionSegs(same, now)).toEqual(bold);
    expect(versionDescriptionSegs(other, now)).toBeNull();
    // an unrecorded format with different text is a change by text
    expect(fieldChanged("catalogDescription", other, now)).toBe(true);
    expect(fieldChanged("catalogDescription", same, now)).toBe(false);
  });

  it("the legend says what the colors mean", () => {
    expect(COMPARE_LEGEND.added).toContain("נוסף");
    expect(COMPARE_LEGEND.added).toContain("הגרסה הישנה");
    expect(COMPARE_LEGEND.removed).toContain("היה בגרסה הישנה");
    expect(COMPARE_LEGEND.removed).toContain("אינו קיים");
  });
});
