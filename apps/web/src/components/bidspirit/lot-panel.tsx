"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/misc";
import { api } from "@/lib/api";
import { fmt } from "@/i18n";
import { ITEM_STATUS_LABEL } from "@/lib/bidspirit-labels";
import type { LotSyncDetail } from "@/server/bidspirit/views";
import { ConflictDialog, DiffTable, SyncStateBadge, useStartSync } from "./shared";
import { pollWhileHere } from "@/lib/active-polling";

/**
 * The lot's one synchronization status, what changed since it was sent, and a focused update. Shown only for lots of a
 * catalog that is linked to a sale. `stamp` changes when the page's data changes.
 */
export function BidspiritLotPanel({ lotId, stamp }: { lotId: string; stamp: string }) {
  const [data, setData] = useState<LotSyncDetail | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const load = useCallback(() => api<LotSyncDetail>(`/api/lots/${lotId}/bidspirit`).then(setData, () => undefined), [lotId]);
  const view = data?.linked ? data.view : null;
  const syncing = view?.state === "SYNCING";
  const auto = !!(data?.linked && data.autoSync);
  const unlinked = data?.linked === false;
  useEffect(() => {
    void load();
    // a catalog that is not published anywhere is not asked again and again
    if (unlinked) return;
    // edits on this page are saved in place, so the status is re-read quietly
    // (only while the person is here: a page left open all day does not ask thousands of times)
    return pollWhileHere(() => void load(), syncing ? 3000 : auto ? 20_000 : 60_000);
  }, [load, stamp, syncing, unlinked, auto]);

  const sync = useStartSync(data?.catalogId ?? "", !!(data?.linked && data.perms.approve), () => void load());
  if (!data?.linked || !view) return null;
  const blocking = view.issues.filter((i) => i.blocking);
  const canSync = data.perms.sync && view.canSync && (data.initialDone || !!view.externalId);
  const changed = !!view.syncedAt && !!view.diff?.any;

  return (
    <Panel title="ביטספיריט" actions={<SyncStateBadge state={view.state} label={view.stateLabel} />} bodyClassName="space-y-3 p-4">
      <div data-testid="bidspirit-lot" data-state={view.state} className="space-y-3 text-[13px]">
        {data.mode === "MOCK" && <p className="text-[12px] text-info">סימולציה</p>}
        {syncing && (
          <p className="rounded-md bg-info-soft px-3 py-2 font-medium text-info" role="status">
            מסנכרן לביטספיריט…
          </p>
        )}
        {changed && !view.postponed && view.state !== "SYNCING" && (
          <p className="rounded-md bg-accent-soft px-3 py-2 font-medium text-accent-2" role="status">
            הפריט עודכן באבות, אך השינויים עדיין לא עודכנו בביטספיריט.
          </p>
        )}
        {view.state === "WAITING_APPROVAL" && <p className="font-medium text-warn">ממתין לאישור. אפשר לסנכרן רק אחרי שהאישור יושלם.</p>}
        {blocking.length > 0 && view.state !== "SYNCED" && (
          <ul className="list-inside list-disc text-warn">
            {blocking.slice(0, 6).map((i, n) => (
              <li key={n}>
                <Link href={i.href} className="hover:underline">
                  {i.message}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {view.issues.filter((i) => !i.blocking && i.type === "COVER").map((i) => (
          <p key={i.message} className="rounded-md bg-warn-soft px-3 py-2 text-warn">
            {i.message}
          </p>
        ))}
        {view.error && <p className="rounded-md bg-danger-soft px-3 py-2 text-danger">{view.error}</p>}
        {changed && view.diff && <DiffTable diff={view.diff} />}
        {view.syncedAt && (
          <p className="text-[12px] text-muted">
            אומת לאחרונה בביטספיריט: {fmt.dateTime(view.syncedAt)}
            {view.externalId && <> · מזהה <span className="num">{view.externalId}</span></>}
          </p>
        )}
        {data.perms.sync && view.state !== "SYNCED" && view.state !== "SYNCING" && (
          <div className="flex flex-wrap gap-2">
            {view.state === "CONFLICT" ? (
              <Button size="sm" variant="primary" onClick={() => setConflictOpen(true)}>
                בדיקת ההתנגשות
              </Button>
            ) : (
              <Button size="sm" variant="primary" loading={sync.busy} disabled={!canSync} onClick={() => void sync.start({ kind: "LOTS", lotIds: [lotId] })}>
                עדכן עכשיו
              </Button>
            )}
            {changed && !view.postponed && !data.autoSync && (
              <Button size="sm" onClick={() => void api(`/api/lots/${lotId}/bidspirit`, { method: "POST", json: { postpone: view.hash } }).then(load)}>
                מאוחר יותר
              </Button>
            )}
          </div>
        )}
        {data.original && (
          <details>
            <summary className="cursor-pointer text-muted">השוואה להעלאה הראשונה ({fmt.date(data.original.at)})</summary>
            <div className="mt-2">{data.original.diff?.any ? <DiffTable diff={data.original.diff} /> : <p className="text-muted">אין הבדל מהגרסה שהועלתה לראשונה.</p>}</div>
          </details>
        )}
        {data.verification && data.verification.checks.some((c) => c.result !== "ok") && (
          <details>
            <summary className="cursor-pointer text-muted">מה לא אומת</summary>
            <ul className="mt-1 text-muted">
              {data.verification.checks
                .filter((c) => c.result !== "ok")
                .map((c) => (
                  <li key={c.field}>
                    {c.label}: {c.result === "mismatch" ? "לא תואם" : "לא ניתן לאימות"}
                  </li>
                ))}
            </ul>
          </details>
        )}
        {data.history.length > 0 && (
          <details>
            <summary className="cursor-pointer text-muted">היסטוריית סנכרון ({data.history.length})</summary>
            <ul className="mt-1 space-y-1 text-[12px] text-muted">
              {data.history.map((h) => (
                <li key={h.runId}>
                  {fmt.dateTime(h.at)} · {h.by ?? "—"} · {ITEM_STATUS_LABEL[h.status]}
                  {h.changes.length > 0 && ` · ${h.changes.join(", ")}`}
                  {h.error && <span className="text-danger"> · {h.error}</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      {sync.dialog}
      <ConflictDialog lot={conflictOpen ? view : null} canApprove={data.perms.approve} onClose={() => setConflictOpen(false)} onApprove={(approvals) => void sync.start({ kind: "LOTS", lotIds: [lotId], approvals })} />
    </Panel>
  );
}
