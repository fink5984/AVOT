import "server-only";
import { storage } from "../storage";
import type { LoadedLot } from "./source";

/*
 * The hard readiness rules, evaluated on the server from the current data. They use the existing approval, photography
 * and consignor mechanisms; there is no way around a blocking issue.
 */

export const ISSUE_TYPES = {
  ASSIGNMENT: "שיוך למכירה",
  NUMBER: "מספר לוט",
  TITLE: "כותרת קטלוגית",
  DESCRIPTION: "תיאור קטלוגי",
  PRICE: "מחיר פתיחה",
  CURRENCY: "מטבע",
  IMAGES: "תמונות",
  APPROVAL: "אישור",
  PENDING_CHANGES: "שינויים ממתינים",
  PHOTOGRAPHY: "צילום",
  AI: "ניתוח AI",
  COVER: "תמונת שער",
  CONSIGNOR: "מפקיד",
  NOTICE: "לתשומת לב",
  COMMISSION: "עמלת מוכר",
} as const;
export type IssueType = keyof typeof ISSUE_TYPES;

export interface Issue {
  lotId: string;
  lotNumber: number;
  title: string;
  type: IssueType;
  message: string;
  /** where to fix it */
  href: string;
  blocking: boolean;
}

/** blocking issues that mean "somebody still has to approve" */
export const APPROVAL_TYPES: IssueType[] = ["APPROVAL", "PENDING_CHANGES"];

export interface ReadinessContext {
  /** lot ids whose published version already has a designed cover: a missing one would remove it from the platform */
  publishedCover?: Set<string>;
}

export function lotIssues(lot: LoadedLot, all: LoadedLot[], ctx: ReadinessContext = {}): Issue[] {
  const { source: s, facts: f } = lot;
  const issues: Issue[] = [];
  const href = `/lots/${s.lotId}`;
  const title = s.title?.trim() || s.members[0]?.title || "";
  const add = (type: IssueType, message: string, extra: { href?: string; blocking?: boolean } = {}) =>
    issues.push({ lotId: s.lotId, lotNumber: s.lotNumber, title, type, message, href: extra.href ?? href, blocking: extra.blocking ?? true });
  const bookHref = (itemId: string) => (f.combined ? `${href}?book=${itemId}` : href);
  const named = (n: string, m: string) => (f.combined ? `ספר ${n}: ${m}` : m);

  if (f.assignmentStatus !== "ACTIVE" || f.mergedAway) add("ASSIGNMENT", "הלוט אינו משויך כרגע לקטלוג הזה");
  else if (f.commercialStatus !== "ASSIGNED" && f.commercialStatus !== "OFFERED") add("ASSIGNMENT", "מצב המכירה של הלוט (נמכר / לא נמכר / הוסר) אינו מאפשר פרסום");
  if (!Number.isInteger(s.lotNumber) || s.lotNumber < 1) add("NUMBER", "מספר הלוט אינו תקין");
  else if (all.some((o) => o.source.lotId !== s.lotId && o.source.lotNumber === s.lotNumber)) add("NUMBER", "מספר הלוט מופיע בלוט נוסף");
  if (f.numberWaits) add("NUMBER", "המספר עדיין תפוס בביטספיריט. הלוט יעלה אחרי שהלוט המשולב שממתין יאושר");
  if (!s.title?.trim()) add("TITLE", "חסרה כותרת קטלוגית");
  if (!s.description?.trim()) add("DESCRIPTION", "חסר תיאור קטלוגי");

  const price = s.price === null ? null : Number(s.price);
  if (price === null) add("PRICE", "לא הוגדר מחיר פתיחה");
  else if (!(price > 0)) add("PRICE", "מחיר הפתיחה חייב להיות גדול מאפס");
  else if (!Number.isInteger(price)) add("PRICE", "ביטספיריט מקבל סכומים שלמים בלבד. יש לעגל את מחיר הפתיחה.");

  if (!s.images.length) add("IMAGES", "אין תמונה לפרסום");
  for (const broken of f.brokenPictures) add("IMAGES", `קובץ התמונה אינו זמין: ${broken}`);
  if (f.mainPhotoDeleted) add("IMAGES", "התמונה הראשית שנבחרה ללוט נמחקה. יש לבחור תמונה ראשית.");

  for (const b of f.books) {
    if (b.reviewStatus !== "APPROVED") add("APPROVAL", named(b.inventoryNumber, "פרטי הספר לא אושרו"), { href: bookHref(b.itemId) });
    if (b.openConsignorRequest) add("PENDING_CHANGES", named(b.inventoryNumber, "שינוי שהציע המפקיד ממתין להחלטה"), { href: bookHref(b.itemId) });
    if (!b.photos.ready) add("PHOTOGRAPHY", named(b.inventoryNumber, b.photos.reason ?? "הצילום לא הושלם"), { href: bookHref(b.itemId) });
    if (b.aiStatus === "QUEUED" || b.aiStatus === "RUNNING") add("AI", named(b.inventoryNumber, "ניתוח AI פעיל כרגע"), { href: bookHref(b.itemId) });
    if (!b.consignorId) add("CONSIGNOR", named(b.inventoryNumber, "לספר לא משויך מפקיד"), { href: `/inventory/${b.itemId}` });
  }
  if (f.combined) {
    if (!f.lotTextApproved) add("APPROVAL", "פרטי הלוט המשולב לא אושרו (או שהשתנו מאז האישור)");
    if (f.descriptionNeedsUpdate) add("APPROVAL", "התיאור נכתב להרכב קודם של הלוט");
    if (new Set(f.books.map((b) => b.consignorId)).size > 1) add("CONSIGNOR", "ספרי הלוט שייכים למפקידים שונים");
  }
  if (f.lotAiRunning) add("AI", "תיאור AI ללוט נמצא בהכנה");
  if (f.cover === "rendering") add("COVER", "תמונת השער נמצאת בהכנה");
  else if (f.cover === "outdated" && ctx.publishedCover?.has(s.lotId)) add("COVER", "תמונת השער שפורסמה אינה מעודכנת. יש להפיק אותה מחדש (או לבחור בתמונה רגילה).");
  else if (f.cover === "outdated") add("COVER", `אין עדיין תמונה לעיצוב השער, והפריט עולה בלעדיה. הפיקו אותה בדף הלוט. ${f.coverNote ?? ""}`.trim(), { blocking: false });
  else if (f.cover === "flagged") add("COVER", `תמונת השער עולה כמו שהיא, ויש בה מה לתקן: ${f.coverNote}`, { blocking: false });
  // a lot cannot go up for the first time without settled financial terms; one that is already there keeps being updated
  if (f.commissionProblem) add("COMMISSION", f.commissionProblem.message, { href: f.commissionProblem.href, blocking: !f.commissionProblem.published });
  if (f.unlinkedConsignor) add("CONSIGNOR", "המפקיד עוד לא משויך למוכר בביטספיריט", { href: `/consignors/${f.unlinkedConsignor}` });
  if (f.dedicatedText) add("NOTICE", "הטקסט בקטלוג שונה מהטקסט שאושר בספר. אין לטקסט כזה שלב אישור נפרד.", { blocking: false });
  return issues;
}

/** Every picture of the given lots can really be read from storage. */
export async function storageIssues(lots: LoadedLot[]): Promise<Issue[]> {
  const out: Issue[] = [];
  const queue = lots.flatMap((l) => l.source.images.map((i) => ({ lot: l, ref: i })));
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let i = next++; i < queue.length; i = next++) {
        const { lot, ref } = queue[i]!;
        if (await storage().exists(ref.storageKey).catch(() => false)) continue;
        const s = lot.source;
        out.push({ lotId: s.lotId, lotNumber: s.lotNumber, title: s.title ?? s.members[0]?.title ?? "", type: "IMAGES", message: `קובץ התמונה חסר באחסון: ${ref.label}`, href: `/lots/${s.lotId}`, blocking: true });
      }
    }),
  );
  return out;
}

export async function evaluate(lots: LoadedLot[], all: LoadedLot[], ctx: ReadinessContext = {}, opts: { checkFiles?: boolean } = {}): Promise<Issue[]> {
  const issues = [...lots.flatMap((l) => lotIssues(l, all, ctx)), ...(opts.checkFiles ? await storageIssues(lots) : [])];
  return issues.sort((a, b) => a.lotNumber - b.lotNumber);
}
