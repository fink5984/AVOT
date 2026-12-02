/*
 * The photography rule of the system. A book whose photography is not finished may be received, typed in, edited, saved
 * as a draft and photographed - and nothing more: it cannot get its details finally approved, cannot be assigned to a
 * catalog, cannot join a combined lot and cannot be analysed by the AI from its photos. The photo count says nothing
 * about it: the official photography status does (the same LotStatus values the capture workflow uses - no status of
 * its own), together with the real state of the files (see server/services/photo-readiness.ts):
 *
 *   NOT_STARTED / IN_PROGRESS / PENDING_REVIEW / NEEDS_RESHOOT → not allowed
 *   COMPLETED                                                  → allowed when, besides, a valid photo exists (its main file
 *                                                                uploaded and verified), no upload / image processing is
 *                                                                still running and no capture session is active on the book
 *
 * PENDING_REVIEW is "photography done, waiting for somebody to confirm the series is complete": until it is confirmed
 * (COMPLETED) the series is not final. The rule is the same for every action (and for an admin too); only the sentence
 * differs. This file is shared by the server (the real enforcement) and the buttons (to explain why they are disabled);
 * it must stay free of server-only imports.
 */

export type PhotoGateAction = "ai" | "approve" | "assign" | "combine";

export const PHOTO_GATE_MESSAGES: Record<PhotoGateAction, string> = {
  ai: "לא ניתן לבצע ניתוח AI לפני השלמת צילום הספר.",
  approve: "לא ניתן לאשר את פרטי הספר לפני השלמת הצילום.",
  assign: "לא ניתן לשייך את הספר לקטלוג לפני השלמת הצילום.",
  combine: "לא ניתן להוסיף את הספר ללוט משולב לפני השלמת הצילום.",
};

/**
 * A book is never created straight INTO a catalog: it is received in the inventory, photographed, and only then assigned.
 * (The new-book entry points of the catalog page, the duplicate-as-new-book action and the lots CSV import are closed.)
 */
export const CATALOG_INTAKE_BLOCKED = "לא ניתן ליצור ספר חדש ישירות בקטלוג: ספר משויך לקטלוג רק לאחר השלמת הצילום. יש לקלוט את הספר במלאי, לצלם אותו, ואז לשייך אותו לקטלוג.";

/** the sentence of the analysis (kept: the first user of the rule) */
export const PHOTO_GATE_MESSAGE = PHOTO_GATE_MESSAGES.ai;

const REASON: Record<string, string> = {
  NOT_STARTED: "הספר טרם צולם",
  IN_PROGRESS: "הספר נמצא בצילום",
  PENDING_REVIEW: "הצילום ממתין לאישור השלמת סדרת התמונות",
  NEEDS_RESHOOT: "נדרש צילום חוזר של הספר",
};

/** null = photography is complete; otherwise the full sentence the UI / API shows. */
export function photoGateBlock(photoStatus: string | null | undefined, action: PhotoGateAction = "ai"): string | null {
  if (!photoStatus || photoStatus === "COMPLETED") return null;
  return `${PHOTO_GATE_MESSAGES[action]} (${REASON[photoStatus] ?? "הצילום לא הושלם"})`;
}

/** The short reason shown on a disabled picker row / button ("הספר טרם צולם"), without the action sentence. */
export function photoGateShortReason(photoStatus: string | null | undefined): string | null {
  if (!photoStatus || photoStatus === "COMPLETED") return null;
  return REASON[photoStatus] ?? "הצילום לא הושלם";
}
