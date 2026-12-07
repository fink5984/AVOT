"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { api, ApiError, errorMessage } from "@/lib/api";
import { LOT_STATE_TONE, type LotSyncState } from "@/lib/bidspirit-labels";
import type { LotSyncView } from "@/server/bidspirit/views";
import type { Issue } from "@/server/bidspirit/readiness";

export const SyncStateBadge = ({ state, label }: { state: LotSyncState; label: string }) => <Badge tone={LOT_STATE_TONE[state]}>{label}</Badge>;

export interface Approvals {
  removeImages?: boolean;
  overwriteRemote?: boolean;
  adoptExisting?: string[];
  publishedSale?: boolean;
}

export interface SyncRequest {
  kind: "CHANGES" | "LOTS" | "RETRY";
  lotIds?: string[];
  approvals?: Approvals;
}

/**
 * Starts a synchronization. A published (or unknown) sale asks for an explicit confirmation first; a readiness block is
 * handed to the caller to show.
 */
export function useStartSync(catalogId: string, canApprove: boolean, after: () => void, onBlocked?: (issues: Issue[]) => void) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [published, setPublished] = useState<{ message: string; request: SyncRequest } | null>(null);

  async function start(request: SyncRequest) {
    setBusy(true);
    try {
      const r = await api<{ runId: string | null; lots: number; skipped: Issue[] }>(`/api/catalogs/${catalogId}/bidspirit/sync`, { method: "POST", json: request });
      const waiting = new Set(r.skipped.map((i) => i.lotId)).size;
      if (!r.runId) toast.info(waiting ? `${waiting} לוטים ממתינים לאישור או לתיקון, ואין לוטים אחרים לסנכרן` : "הכול כבר מסונכרן. אין מה לשלוח.");
      else toast.success(`הסנכרון התחיל: ${r.lots} לוטים`, waiting ? { detail: `${waiting} לוטים לא נכללו כי אינם מוכנים` } : undefined);
      after();
    } catch (err) {
      const details = err instanceof ApiError ? (err.details as { code?: string; issues?: Issue[] } | undefined) : undefined;
      if (details?.code === "PUBLISHED_SALE") setPublished({ message: errorMessage(err), request });
      else {
        toast.error(errorMessage(err));
        if (details?.issues) onBlocked?.(details.issues);
      }
    } finally {
      setBusy(false);
    }
  }

  const dialog = (
    <Dialog
      open={!!published}
      onClose={() => setPublished(null)}
      title="מכירה מפורסמת"
      description={published?.message}
      width="sm"
      footer={
        <>
          {canApprove && (
            <Button
              variant="danger"
              onClick={() => {
                const p = published!;
                setPublished(null);
                void start({ ...p.request, approvals: { ...p.request.approvals, publishedSale: true } });
              }}
            >
              אישור וסנכרון
            </Button>
          )}
          <Button onClick={() => setPublished(null)}>ביטול</Button>
        </>
      }
    >
      <p className="text-[13.5px] text-ink-2">{canApprove ? "הסנכרון לא מפרסם ולא מבטל פרסום, אבל מה שישתנה ייראה לקונים." : "עדכון מכירה מפורסמת דורש הרשאת אישור."}</p>
    </Dialog>
  );
  return { start, busy, dialog };
}

const APPROVE_LABEL: Record<string, string> = {
  remove_images: "אישור מחיקת התמונות שהוחלפו ועדכון",
  remote_changed: "החלפת מה ששונה בביטספיריט בנתוני אבות",
  remote_missing: "יצירת הפריט מחדש בביטספיריט",
  unknown_lot: "זה אותו פריט: עדכונו מאבות",
  uncertain: "זה אותו פריט: עדכונו מאבות",
};

export function approvalsFor(lot: LotSyncView): Approvals | null {
  const kind = lot.conflict?.kind;
  if (kind === "remove_images") return { removeImages: true };
  if (kind === "remote_changed" || kind === "remote_missing") return { overwriteRemote: true };
  if ((kind === "unknown_lot" || kind === "uncertain") && lot.conflict?.externalId) return { adoptExisting: [lot.lotId] };
  return null;
}

/** The conflict of one lot, what each side holds, and the one explicit way forward. */
export function ConflictDialog({ lot, canApprove, onClose, onApprove }: { lot: LotSyncView | null; canApprove: boolean; onClose: () => void; onApprove: (approvals: Approvals) => void }) {
  const approvals = lot ? approvalsFor(lot) : null;
  return (
    <Dialog
      open={!!lot}
      onClose={onClose}
      title={lot ? `בדיקת התנגשות · לוט ${lot.lotNumber}` : "התנגשות"}
      description={lot?.conflict?.message}
      width="lg"
      footer={
        <>
          {approvals && canApprove && (
            <Button
              variant="danger"
              onClick={() => {
                onApprove(approvals);
                onClose();
              }}
            >
              {APPROVE_LABEL[lot!.conflict!.kind]}
            </Button>
          )}
          <Button onClick={onClose}>סגירה</Button>
        </>
      }
    >
      {lot?.conflict?.changes?.length ? (
        <div className="overflow-x-auto rounded-md border border-rule">
          <table className="w-full text-[13px]">
            <thead className="bg-stone-2 text-muted">
              <tr>
                <th className="px-3 py-1.5 text-start font-medium">שדה</th>
                <th className="px-3 py-1.5 text-start font-medium">מה שאבות שלחה</th>
                <th className="px-3 py-1.5 text-start font-medium">מה שיש עכשיו בביטספיריט</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {lot.conflict.changes.map((c) => (
                <tr key={c.field} className="align-top">
                  <td className="px-3 py-1.5 font-medium">{c.label}</td>
                  <td className="whitespace-pre-wrap break-words px-3 py-1.5">{c.ours || "—"}</td>
                  <td className="whitespace-pre-wrap break-words px-3 py-1.5">{c.theirs || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-[13.5px] text-ink-2">{approvals ? (canApprove ? "שום דבר לא ישתנה בביטספיריט בלי לחיצה על כפתור האישור." : "אישור הפעולה דורש הרשאה נפרדת.") : "יש לטפל בכך ישירות בביטספיריט ואז לנסות שוב."}</p>
      )}
    </Dialog>
  );
}

export function DiffTable({ diff }: { diff: NonNullable<LotSyncView["diff"]> }) {
  const images = [
    diff.images.added.length && `נוספו: ${diff.images.added.join(", ")}`,
    diff.images.replaced.length && `הוחלפו: ${diff.images.replaced.join(", ")}`,
    diff.images.removed.length && `הוסרו: ${diff.images.removed.join(", ")}`,
    diff.images.reordered && "הסדר השתנה",
  ].filter(Boolean) as string[];
  return (
    <div className="space-y-2 text-[12.5px]">
      {diff.fields.map((f) => (
        <div key={f.field} className="rounded-md border border-rule bg-paper px-3 py-2">
          <div className="font-medium text-ink">{f.label}</div>
          <div className="mt-1 grid gap-1">
            <div className="text-muted">
              בביטספיריט: <span className="line-clamp-3 whitespace-pre-wrap break-words text-ink-2">{f.before || "—"}</span>
            </div>
            <div className="text-muted">
              באבות: <span className="line-clamp-3 whitespace-pre-wrap break-words font-medium text-ink">{f.after || "—"}</span>
            </div>
          </div>
        </div>
      ))}
      {images.length > 0 && <p className="text-ink-2">תמונות · {images.join(" · ")}</p>}
      {diff.books.added.length > 0 && <p className="text-ink-2">ספרים שנוספו: {diff.books.added.join(", ")}</p>}
      {diff.books.removed.length > 0 && <p className="text-ink-2">ספרים שהוסרו: {diff.books.removed.join(", ")}</p>}
      {diff.tags && <p className="text-ink-2">תגיות: {diff.tags.after.join(", ") || "—"}</p>}
    </div>
  );
}
