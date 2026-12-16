import { htmlToText, RICH_FIELDS } from "./html";
import { fieldLabel, type LotPayload } from "./mapper";
import { tagName } from "./tags";

/* The semantic difference between what was last sent (and verified) and what AVOT would send now. */

export interface LotDiff {
  any: boolean;
  fields: { field: string; label: string; before: string; after: string }[];
  images: { added: string[]; removed: string[]; replaced: string[]; reordered: boolean; mainChanged: boolean };
  books: { added: string[]; removed: string[] };
  tags: { before: string[]; after: string[] } | null;
}

export function diffPayload(before: LotPayload, after: LotPayload): LotDiff {
  const fields: LotDiff["fields"] = [];
  for (const f of new Set([...Object.keys(before.fields), ...Object.keys(after.fields)])) {
    // a field AVOT stopped managing (no category match any more) is left alone on the platform: not a change to send
    if (after.fields[f] === undefined) continue;
    const a = before.fields[f] ?? "";
    const b = after.fields[f]!;
    // shown to a person as text, not as markup
    const show = (v: string) => (f === "largeDisplay" ? (v === "true" ? "כן" : "") : f === "isHidden" ? (v === "true" ? "כן" : "לא") : RICH_FIELDS.has(f) ? htmlToText(v) : v);
    if (a !== b) fields.push({ field: f, label: fieldLabel(f), before: show(a), after: show(b) });
  }

  const old = new Map(before.images.map((i) => [i.key, i]));
  const now = new Map(after.images.map((i) => [i.key, i]));
  const added = after.images.filter((i) => !old.has(i.key)).map((i) => i.label);
  const removed = before.images.filter((i) => !now.has(i.key)).map((i) => i.label);
  const replaced = after.images.filter((i) => old.has(i.key) && old.get(i.key)!.fingerprint !== i.fingerprint).map((i) => i.label);
  const commonBefore = before.images.filter((i) => now.has(i.key)).map((i) => i.key);
  const commonAfter = after.images.filter((i) => old.has(i.key)).map((i) => i.key);
  const reordered = commonBefore.join("|") !== commonAfter.join("|");
  const mainChanged = before.images[0]?.key !== after.images[0]?.key;

  const oldBooks = new Set(before.members.map((m) => m.itemId));
  const newBooks = new Set(after.members.map((m) => m.itemId));
  const books = {
    added: after.members.filter((m) => !oldBooks.has(m.itemId)).map((m) => `${m.inventoryNumber} · ${m.title}`),
    removed: before.members.filter((m) => !newBooks.has(m.itemId)).map((m) => `${m.inventoryNumber} · ${m.title}`),
  };
  const sorted = (t: string[]) => [...t].sort().join("|");
  const tags = after.tags.length && sorted(before.tags) !== sorted(after.tags) ? { before: before.tags.map(tagName), after: after.tags.map(tagName) } : null;
  const images = { added, removed, replaced, reordered, mainChanged };
  const any = fields.length > 0 || added.length > 0 || removed.length > 0 || replaced.length > 0 || reordered || books.added.length > 0 || books.removed.length > 0 || !!tags;
  return { any, fields, images, books, tags };
}

/** One line per kind of change, for the lists and the history. */
export function describeDiff(d: LotDiff): string[] {
  const out = d.fields.map((f) => `${f.label} השתנה`);
  if (d.images.added.length) out.push(`נוספו ${d.images.added.length} תמונות`);
  if (d.images.replaced.length) out.push(`הוחלפו ${d.images.replaced.length} תמונות`);
  if (d.images.removed.length) out.push(`הוסרו ${d.images.removed.length} תמונות`);
  if (d.images.reordered) out.push("סדר התמונות השתנה");
  if (d.books.added.length) out.push(`נוספו ${d.books.added.length} ספרים ללוט`);
  if (d.books.removed.length) out.push(`הוסרו ${d.books.removed.length} ספרים מהלוט`);
  if (d.tags) out.push("התגיות השתנו");
  return out;
}
