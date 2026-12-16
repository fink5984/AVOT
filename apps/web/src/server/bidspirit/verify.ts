import { decodeEntities, htmlToText, RICH_FIELDS, stripMarks } from "./html";
import { fieldLabel, type LotPayload } from "./mapper";
import { currencyCode, type RemoteLot } from "./platform";

/*
 * Verification by reading back. A successful HTTP answer is not a synchronized lot: a lot counts as synchronized only
 * when the values read from the platform equal what was sent. What the platform does not return is recorded as
 * "cannot be verified", never as verified.
 */

export type CheckResult = "ok" | "mismatch" | "unverifiable";

export interface Check {
  field: string;
  label: string;
  result: CheckResult;
  expected?: string;
  actual?: string;
}

export interface Verification {
  ok: boolean;
  checks: Check[];
  at: string;
}

/** without these a lot is not "synchronized" */
const CORE = new Set(["itemIndex", "mainLangName", "mainLangDesc", "startPrice", "isHidden", "images", "unique"]);
const NUMERIC = new Set(["startPrice", "categoryId"]);

/** Differences of form that mean nothing: line endings, <br>, the common entities, trailing spaces, 150.00 = 150. */
export function normalizeValue(field: string, v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  // the platform spaces commas its own way: a space between commas that follow each other (",,,," comes back as ", ,, ,") and
  // one after a comma that had none ("שלפנינו,לא" comes back as "שלפנינו, לא"): the same text
  const commas = (t: string) => t.replace(/,[ \t]+(?=,)/g, ",").replace(/,(?=[^\s,])/g, ", ");
  if (RICH_FIELDS.has(field)) return commas(htmlToText(s, true));
  if (NUMERIC.has(field) && s.trim() !== "" && Number.isFinite(Number(s))) return String(Number(s));
  if (field === "currency") return currencyCode(s);
  s = decodeEntities(s.replace(/<br\s*\/?>/gi, "\n"));
  return commas(s.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[ \t ]+/g, " ").replace(/ $/gm, "").trim());
}

export const sameValue = (field: string, a: unknown, b: unknown) => normalizeValue(field, a) === normalizeValue(field, b);

/**
 * What a value IS once spacing and the look of punctuation mean nothing: no white space of any kind (spaces, tabs, line breaks,
 * no-break and zero-width spaces, direction marks), one form of quotation marks, apostrophes, dashes and ellipsis. The platform
 * sets spaces around punctuation its own way and may replace such marks; whatever it does to them, the letters, digits and the
 * order of the marks must be ours. This is what the check AFTER an upload compares (a difference of spacing is not a failure of
 * the upload); deciding whether something has to be sent still looks at the text as it is written.
 */
export function looseKey(field: string, v: unknown): string {
  return normalizeValue(field, v)
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff\u00ad]/g, "")
    .replace(/[\s\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, "")
    .replace(/[׳’‘`´ʼ]/g, "'")
    .replace(/[״“”„«»]/g, '"')
    .replace(/[‐‑‒–—―־]/g, "-")
    .replace(/…/g, "...");
}

export const looselySame = (field: string, a: unknown, b: unknown) => looseKey(field, a) === looseKey(field, b);

export function checkFields(payload: LotPayload, remote: RemoteLot): Check[] {
  return Object.entries(payload.fields).map(([field, expected]) => {
    const label = fieldLabel(field);
    if (!(field in remote.fields)) {
      // an empty value that the platform omits is what was asked for
      return expected === "" ? { field, label, result: "ok" } : { field, label, result: "unverifiable", expected };
    }
    const actual = remote.fields[field];
    return looselySame(field, expected, actual) ? { field, label, result: "ok" } : { field, label, result: "mismatch", expected, actual: String(actual ?? "") };
  });
}

/**
 * `names` = the platform names of our pictures in the wanted order. Pictures that are not ours may follow them (they
 * are never deleted); one in front of ours or between them is a mismatch.
 */
export function checkImages(names: string[], remote: RemoteLot): Check[] {
  const label = "תמונות";
  if (remote.images === null) return [{ field: "images", label, result: "unverifiable", expected: `${names.length} תמונות` }];
  const head = remote.images.slice(0, names.length);
  const same = head.length === names.length && head.every((n, i) => n === names[i]);
  const extra = remote.images.length - names.length;
  const checks: Check[] = [
    same
      ? { field: "images", label, result: "ok" }
      : { field: "images", label, result: "mismatch", expected: `${names.length} תמונות בסדר: ${names.join(", ")}`, actual: remote.images.join(", ") },
  ];
  if (same && extra > 0) checks.push({ field: "foreignImages", label: "תמונות שאינן מאבות", result: "unverifiable", actual: `${extra} תמונות נוספות קיימות בביטספיריט אחרי התמונות של אבות` });
  // the platform gives names, not contents
  checks.push({ field: "imageContent", label: "תוכן התמונות", result: "unverifiable" });
  return checks;
}

export function verifyLot(payload: LotPayload, remote: RemoteLot, names: string[], extra: Check[] = []): Verification {
  const checks = [...checkFields(payload, remote), ...checkImages(names, remote), ...extra];
  const ok = checks.every((c) => c.result === "ok" || (c.result === "unverifiable" && !CORE.has(c.field)));
  return { ok, checks, at: new Date().toISOString() };
}

export function verificationProblem(v: Verification): string {
  const bad = v.checks.filter((c) => c.result === "mismatch" || (c.result === "unverifiable" && CORE.has(c.field)));
  return bad.map((c) => (c.result === "mismatch" ? `${c.label} לא תואם` : `${c.label}: לא ניתן לאימות`)).join(", ");
}

/** The platform's values of the managed fields and pictures, as last seen right after our own work. */
export interface Baseline {
  fields: Record<string, string>;
  images: string[] | null;
}

export function baselineOf(remote: RemoteLot, managed: string[]): Baseline {
  return { fields: Object.fromEntries(managed.map((f) => [f, normalizeValue(f, remote.fields[f])])), images: remote.images };
}

export interface RemoteChange {
  field: string;
  label: string;
  /** what AVOT left there */
  ours: string;
  /** what is there now */
  theirs: string;
}

/**
 * What was changed on the platform since our last work. A value that already equals what we are about to send is not a
 * conflict (it is also how a lost answer of our own write looks).
 */
export function remoteChanges(baseline: Baseline, remote: RemoteLot, intended: Record<string, string> = {}): RemoteChange[] {
  const out: RemoteChange[] = [];
  for (const [field, ours] of Object.entries(baseline.fields)) {
    if (!(field in remote.fields) && ours !== "") continue;
    const theirs = normalizeValue(field, remote.fields[field]);
    if (theirs === ours) continue;
    // "theirs" is already normalized: only the intended value is normalized here
    if (field in intended && normalizeValue(field, intended[field]) === theirs) continue;
    out.push({ field, label: fieldLabel(field), ours: stripMarks(ours), theirs: stripMarks(theirs) });
  }
  if (baseline.images && remote.images && baseline.images.join("|") !== remote.images.join("|")) {
    out.push({ field: "images", label: "תמונות", ours: baseline.images.join(", "), theirs: remote.images.join(", ") });
  }
  return out;
}
