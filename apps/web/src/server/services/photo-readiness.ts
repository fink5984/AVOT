import "server-only";
import { db, type Tx } from "../db";
import { AppError } from "../errors";
import { PHOTO_GATE_MESSAGES, photoGateBlock, type PhotoGateAction } from "@/lib/photo-gate";

/*
 * The server side of the photography rule (rules and wording: src/lib/photo-gate.ts). "Photography is complete" means ALL of:
 *   - the photography status is COMPLETED (never inferred from the photo count),
 *   - at least one live photo has its main file uploaded AND verified in storage,
 *   - no upload of a live photo is still unfinished (waiting, uploading, failed),
 *   - no green-screen processing is still queued or at its fast preview,
 *   - no capture session is actively working on the book.
 *
 * It is one rule with four callers, each with its own sentence (action):
 *   ai       an analysis is requested / taken by the worker / about to call the model (ai-analysis.ts)
 *   approve  the final approval of the details: staff, a re-approval, a consignor's own approval (item-review.ts, consignor-portal)
 *   assign   a book is assigned to a catalog, one or many (assignments.ts)
 *   combine  a book joins a combined lot (lot-members.ts)
 * Each caller checks it before doing anything and again INSIDE its transaction, with the book row locked, so photography
 * re-opened between the check and the write cannot slip through. Nobody is exempt (an admin too).
 */

/** a capture session with this much recent activity counts as "the photographer is working on the book" */
const SESSION_ACTIVE_MS = 10 * 60 * 1000;

export type PhotoReadinessCode = "PHOTOGRAPHY_NOT_COMPLETE" | "NO_VALID_PHOTO" | "CAPTURE_SESSION_ACTIVE" | "UPLOADS_PENDING" | "PROCESSING_PENDING";

export interface PhotoReadiness {
  ready: boolean;
  /** the sentence to show (null when ready) */
  reason: string | null;
  code: PhotoReadinessCode | null;
}

const ok: PhotoReadiness = { ready: true, reason: null, code: null };

export interface ReadinessOptions {
  /** what the caller is about to do: picks the sentence (default: the analysis) */
  action?: PhotoGateAction;
  /** the automatic analysis after "סיום פריט": the studio's capture session is still open on the book then, and that is expected */
  ignoreSession?: boolean;
}

type GroupCount = { inventoryItemId: string | null; _count: { _all: number } }[];
const countBy = async (rows: PromiseLike<unknown>) => new Map((await rows as GroupCount).filter((r) => r.inventoryItemId).map((r) => [r.inventoryItemId as string, r._count._all]));

/** Readiness of many books with a handful of queries (no query per book): the lists, pickers and bulk actions use it. */
export async function photoReadinessMany(itemIds: string[], tx: Tx | typeof db = db, opts: ReadinessOptions = {}): Promise<Map<string, PhotoReadiness>> {
  const action = opts.action ?? "ai";
  const ids = [...new Set(itemIds)];
  const out = new Map<string, PhotoReadiness>();
  if (!ids.length) return out;
  const live = { inventoryItemId: { in: ids }, deletedAt: null } as const;
  const [items, sessions, uploads, processing, valid] = await Promise.all([
    tx.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, photoStatus: true } }),
    opts.ignoreSession
      ? Promise.resolve(new Map<string, number>())
      : countBy(tx.captureSession.groupBy({ by: ["inventoryItemId"], where: { inventoryItemId: { in: ids }, status: "ACTIVE", lastActivityAt: { gt: new Date(Date.now() - SESSION_ACTIVE_MS) } }, _count: { _all: true } }) ),
    // the displayable original of a live photo that is not verified in storage yet (uploading, waiting, failed)
    countBy(tx.photoAsset.groupBy({ by: ["inventoryItemId"], where: { ...live, files: { some: { role: "PRIMARY", uploadStatus: { not: "VERIFIED" } } } }, _count: { _all: true } })),
    // green-screen processing (rotation / background / crop) still queued or only at its fast preview
    countBy(tx.photoAsset.groupBy({ by: ["inventoryItemId"], where: { ...live, imageState: { in: ["QUEUED", "PREVIEW_READY"] } }, _count: { _all: true } })),
    // a valid photo: live, its main file uploaded and verified
    countBy(tx.photoAsset.groupBy({ by: ["inventoryItemId"], where: { ...live, files: { some: { role: "PRIMARY", uploadStatus: "VERIFIED" } } }, _count: { _all: true } })),
  ]);
  const byId = new Map(items.map((i) => [i.id, i]));
  const msg = PHOTO_GATE_MESSAGES[action];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) {
      out.set(id, { ready: false, reason: "הספר לא נמצא", code: "PHOTOGRAPHY_NOT_COMPLETE" });
      continue;
    }
    const status = photoGateBlock(item.photoStatus, action);
    if (status) out.set(id, { ready: false, reason: status, code: "PHOTOGRAPHY_NOT_COMPLETE" });
    else if ((sessions.get(id) ?? 0) > 0) out.set(id, { ready: false, reason: `${msg} (הספר נמצא כעת בצילום פעיל)`, code: "CAPTURE_SESSION_ACTIVE" });
    else if ((uploads.get(id) ?? 0) > 0) out.set(id, { ready: false, reason: `${msg} (${uploads.get(id)} תמונות עדיין לא הועלו ואומתו)`, code: "UPLOADS_PENDING" });
    else if ((processing.get(id) ?? 0) > 0) out.set(id, { ready: false, reason: `${msg} (עיבוד ${processing.get(id)} תמונות עדיין לא הסתיים)`, code: "PROCESSING_PENDING" });
    else if (!(valid.get(id) ?? 0)) out.set(id, { ready: false, reason: `${msg} (אין לספר תמונה תקינה שהועלתה ואומתה)`, code: "NO_VALID_PHOTO" });
    else out.set(id, ok);
  }
  return out;
}

export async function photoReadiness(itemId: string, tx: Tx | typeof db = db, opts: ReadinessOptions = {}): Promise<PhotoReadiness> {
  return (await photoReadinessMany([itemId], tx, opts)).get(itemId)!;
}

/** Throws the clear 409 the API returns (and the worker records on the run) when the photos are not final. */
export async function assertPhotosReady(itemId: string, tx: Tx | typeof db = db, opts: ReadinessOptions = {}) {
  const r = await photoReadiness(itemId, tx, opts);
  if (!r.ready) throw new AppError("CONFLICT", r.reason!, { code: r.code ?? "PHOTOGRAPHY_NOT_COMPLETE" });
}

/** The same for several books at once (a bulk assignment, a combined lot): the first book that is not ready names itself. */
export async function assertAllPhotosReady(itemIds: string[], tx: Tx | typeof db = db, opts: ReadinessOptions = {}) {
  const many = await photoReadinessMany(itemIds, tx, opts);
  const bad = itemIds.find((id) => !many.get(id)?.ready);
  if (!bad) return;
  const r = many.get(bad)!;
  const n = await tx.inventoryItem.findUnique({ where: { id: bad }, select: { inventoryNumber: true } });
  throw new AppError("CONFLICT", itemIds.length > 1 && n ? `${n.inventoryNumber}: ${r.reason}` : r.reason!, { code: r.code ?? "PHOTOGRAPHY_NOT_COMPLETE", itemId: bad });
}
