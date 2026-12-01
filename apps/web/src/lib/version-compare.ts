import type { Segment } from "./rich-text";
import { sameFormattedText } from "./text-diff";

/*
 * "היסטוריית גרסאות": what the comparison of an OLD version with the CURRENT details shows, and in which direction.
 *
 * The direction is fixed and never depends on what a restore would do: the old version is the "before", the current
 * details are the "after". So a word that exists now and did not exist then is ADDED (green), and a word that existed
 * then and is gone now is REMOVED (red, struck through). (The consignor-changes screen uses the same text diff with its
 * own meaning: official text -> consignor proposal; nothing here changes it.)
 *
 * Pure (no server imports), shared by the dialog and the unit tests.
 */

/** The reading area: the catalog headline and description. Everything else is under "פרטים ביבליוגרפיים נוספים". */
export const MAIN_FIELDS = [
  ["catalogHeadline", "כותרת קטלוגית"],
  ["catalogDescription", "תיאור קטלוגי"],
] as const;

export const EXTRA_FIELDS = [
  ["title", "שם הפריט"],
  ["subtitle", "כותרת משנה"],
  ["author", "מחבר / יוצר"],
  ["printPlace", "מקום דפוס"],
  ["printYear", "שנת דפוס"],
  ["publisher", "מדפיס / הוצאה"],
  ["edition", "מהדורה"],
  ["extent", "היקף / דפים"],
  ["itemType", "סוג הפריט"],
  ["bibliographicNotes", "פרטים ביבליוגרפיים"],
  ["conditionNotes", "מצב העותק"],
] as const;

export type MainField = (typeof MAIN_FIELDS)[number][0];
export type ExtraField = (typeof EXTRA_FIELDS)[number][0];
export type VersionField = MainField | ExtraField;

export const FIELD_LABEL: Record<VersionField, string> = Object.fromEntries([...MAIN_FIELDS, ...EXTRA_FIELDS]) as Record<VersionField, string>;
export const LONG_FIELDS = new Set<VersionField>(["bibliographicNotes", "conditionNotes", "catalogDescription"]);

export type VersionViewMode = "compare" | "old" | "side";

export interface VersionTextState {
  values: Partial<Record<VersionField, string | null>>;
  /** the description's formatting (null = none, or unknown when formatKnown is false) */
  descriptionSegs: Segment[] | null;
  /** false = the formatting of this saved state was never recorded */
  formatKnown?: boolean;
}

const same = (a: string | null | undefined, b: string | null | undefined) => (a || null) === (b || null);

/**
 * The formatting to show with a saved version's description: its own when it was recorded; when it was not, the current
 * formatting only while the text is exactly the same (then it is the same text, formatted as now), otherwise none.
 */
export function versionDescriptionSegs(version: VersionTextState, current: VersionTextState): Segment[] | null {
  if (version.formatKnown !== false) return version.descriptionSegs;
  return same(current.values.catalogDescription, version.values.catalogDescription) ? current.descriptionSegs : null;
}

export interface FieldSide {
  text: string | null;
  segs: Segment[] | null;
}

/** The two sides of one field's comparison: `before` = the old version, `after` = the current details. */
export function compareSides(field: VersionField, version: VersionTextState, current: VersionTextState): { before: FieldSide; after: FieldSide } {
  const desc = field === "catalogDescription";
  return {
    before: { text: version.values[field] ?? null, segs: desc ? versionDescriptionSegs(version, current) : null },
    after: { text: current.values[field] ?? null, segs: desc ? current.descriptionSegs : null },
  };
}

/** Does this field differ between the old version and the current details (text, and for the description also formatting)? */
export function fieldChanged(field: VersionField, version: VersionTextState, current: VersionTextState): boolean {
  const { before, after } = compareSides(field, version, current);
  if (field === "catalogDescription") {
    // a description whose formatting was never recorded is compared by text only: nothing is invented about its bold words
    if (version.formatKnown === false && !same(before.text, after.text)) return true;
    return !sameFormattedText(before.text, before.segs, after.text, after.segs);
  }
  return !same(before.text, after.text);
}

/** The "other" fields (not the headline / description) that differ - the number shown next to "פרטים ביבליוגרפיים נוספים". */
export function changedExtraFields(version: VersionTextState, current: VersionTextState): ExtraField[] {
  return EXTRA_FIELDS.map(([f]) => f).filter((f) => fieldChanged(f, version, current));
}

export function changedMainFields(version: VersionTextState, current: VersionTextState): MainField[] {
  return MAIN_FIELDS.map(([f]) => f).filter((f) => fieldChanged(f, version, current));
}

/** The words of the legend of the comparison (the single source of the colour meaning). */
export const COMPARE_LEGEND = {
  added: "נוסף מאז הגרסה הישנה, וקיים בגרסה הנוכחית",
  removed: "היה בגרסה הישנה ואינו קיים בגרסה הנוכחית",
  format: "שינוי הדגשה או עיצוב בלבד",
  same: "ללא שינוי: קיים בשתי הגרסאות",
} as const;
