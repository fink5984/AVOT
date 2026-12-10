import "server-only";
import type { Job } from "@prisma/client";
import { db } from "../db";
import { log } from "../log";
import { JobDeferred } from "../jobs/queue";
import { getAiSettings } from "../ai/settings";
import { verifyCopy } from "../design/content";
import { emptyCopy, type DesignCopy } from "../design/types";
import { RendererUnavailable } from "../design/render";
import { designSubject, ensureLeads, renderFinal, renderPreview, upsertDesign } from "./designs";
import { copyFromAnswer, focusedCheck } from "./finalizer";

/*
 * The cover of a lot of several books: the pictures are the books' own leading pictures (designs.ts), and the short
 * texts, Hebrew and English, are written from the lot's approved title and description.
 */

export const LOT_COVER_NOTE = [
  "זהו לוט של כמה ספרים או פריטים שנמכרים יחד, ולא ספר אחד.",
  "titleHe = שם קצר של מה שמאגד אותם (עד 4 מילים: שם כתב העת, הסדרה, האדם או הנושא), כפי שהוא מופיע בתוכן. לא כותרת הלוט כולה.",
  "subtitleHe = מה יש בלוט (למשל כמה חוברות או כרכים, או הייחוס שלהם), עד 7 מילים. החזר אותו תמיד: העתק רצף מילים מהכותרת או מהתיאור בדיוק כפי שהוא כתוב, בלי לדלג על מילים ובלי להוסיף. קצר ככל האפשר (2 עד 4 מילים), ובלי לחזור על מילות titleHe או על השנה.",
  "באנגלית תמיד אותו דבר: titleEn, subtitleEn.",
  "yearHe, yearEn רק כשזו השנה של כל הפריטים; טווח שנים רק ב-subtitle.",
  "authorHe, placeHe, placeEn = null. multiWork = false, points = [], aboutHe = null.",
].join("\n");

/** The texts of the lot's cover, as far as the approved text supports them. */
export async function lotCoverCopy(organizationId: string, itemId: string, text: { headline: string; description: string }, job: Job | null): Promise<DesignCopy> {
  const answer = await focusedCheck(organizationId, itemId, await getAiSettings(organizationId), job, { ...text, previous: emptyCopy(""), cropCaptions: [], note: LOT_COVER_NOTE });
  // the name, what the lot holds, and a year of all of it: no author or place, which belong to single books
  const written = { ...copyFromAnswer(answer, []), multiWork: false, points: [], aboutHe: null, authorHe: null, placeHe: null, placeEn: null };
  return verifyCopy(written, { ...text, bookTitle: null }).copy;
}

/** Composes and renders the cover (job DESIGN_RENDER, mode "lot"). `replace`: a person asked for a new one. */
export async function runLotCoverJob(job: Job) {
  const { designId, replace } = job.payload as { designId: string; replace?: boolean };
  const design = await db.itemDesign.findUnique({ where: { id: designId } });
  if (!design?.lotId) return;
  const { organizationId, inventoryItemId: itemId, lotId } = design;
  const settle = (data: { status: "PREVIEW" | "STALE" | "PENDING" | "FAILED"; error?: string | null; planSource?: string }) => db.itemDesign.update({ where: { id: designId }, data: { error: null, ...data, updatedAt: new Date() } });
  try {
    const subject = await designSubject(organizationId, itemId, lotId);
    if (subject.itemIds.length > 1 && (replace || design.planSource !== "MANUAL")) {
      let copy: DesignCopy | null = null;
      try {
        copy = await lotCoverCopy(organizationId, itemId, { headline: subject.headline, description: subject.description }, job);
      } catch (err) {
        if (err instanceof JobDeferred) throw err;
        log.warn("lot cover texts not written, using the opening words of the title", { designId, err });
      }
      if (replace) await settle({ status: "PENDING", planSource: "AUTO" });
      await upsertDesign(subject, { brief: null, copy, source: "AUTO" }, (await getAiSettings(organizationId)).pipeline.design);
      // still being made: the old picture is not published in the meantime
      await settle({ status: "PENDING" });
    }
    // the big words of the lot's cover too (a failure of the AI never stops the cover)
    await ensureLeads(designId).catch((err) => log.warn("cover lead of the lot not made", { designId, err }));
    await renderPreview(designId);
    await renderFinal(designId, job.createdById);
  } catch (err) {
    if (err instanceof JobDeferred) throw err;
    log.warn("lot cover failed", { designId, err });
    await settle({ status: "FAILED", error: err instanceof RendererUnavailable ? err.message : "הכנת תמונת השער נכשלה" });
  }
}
