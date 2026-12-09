"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpFromLine, ChevronDown, ChevronLeft, ListChecks, RefreshCw, RotateCcw, ScanSearch, Unlink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox, Select } from "@/components/ui/field";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState, Panel, Progress, Stat } from "@/components/ui/misc";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmt } from "@/i18n";
import { CONNECTION_STATUS_LABEL, ITEM_STATUS_LABEL, RUN_KIND_LABEL, RUN_STATUS_LABEL } from "@/lib/bidspirit-labels";
import type { CatalogSyncOverview, LotSyncView, RunDetail, RunSummary } from "@/server/bidspirit/views";
import { ConflictDialog, SyncStateBadge, useStartSync } from "./shared";
import { SaleLinkPanel } from "./sale-link";

type Tab = "readiness" | "lots" | "history";

export function CatalogSync({ initial, canManageConnection }: { initial: CatalogSyncOverview; canManageConnection: boolean }) {
  const toast = useToast();
  const [data, setData] = useState(initial);
  const [tab, setTab] = useState<Tab>(initial.counts.notReady && !initial.link?.firstSyncCompletedAt ? "readiness" : "lots");
  const [busy, setBusy] = useState<string | null>(null);
  const [conflict, setConflict] = useState<LotSyncView | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const base = `/api/catalogs/${data.catalog.id}/bidspirit`;

  const refresh = useCallback(async (files = false) => setData(await api<CatalogSyncOverview>(`${base}${files ? "?files=1" : ""}`)), [base]);
  const sync = useStartSync(data.catalog.id, data.perms.approve, () => void refresh(), () => setTab("readiness"));

  // while a run works, and when the person comes back from fixing a lot
  const working = !!data.activeRun && data.activeRun.status !== "NEEDS_ATTENTION";
  const onItsWay = data.lots.filter((l) => l.state === "SYNCING").length;
  const auto = !!data.link?.autoSync;
  useEffect(() => {
    // with automatic synchronization a change made elsewhere appears here by itself
    const every = working || onItsWay ? 3000 : auto ? 10_000 : 0;
    if (!every) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh().catch(() => undefined);
    }, every);
    return () => clearInterval(timer);
  }, [working, onItsWay, auto, refresh]);
  useEffect(() => {
    const onFocus = () => void refresh().catch(() => undefined);
    window.addEventListener("focus", onFocus);
    // the page may be restored from the router's cache with what it showed before the fix
    onFocus();
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const { counts, link, connection, perms } = data;
  // with automatic synchronization lots go up one by one: there is no all-or-nothing first upload
  const first = !link?.firstSyncCompletedAt && !link?.autoSync;
  const waiting = data.lots.filter((l) => l.canSync).length;
  const retryable = counts.failed + counts.conflicts;
  const canRun = perms.sync && !data.activeRun && !data.blockers.length;

  if (!connection) {
    return (
      <Panel>
        <EmptyState
          icon={<ArrowUpFromLine />}
          title="לא הוגדר חיבור לביטספיריט"
          action={canManageConnection ? <Link href="/settings/integrations" className="font-medium underline">הגדרות ← אינטגרציות</Link> : undefined}
        >
          לבית המכירות {data.catalog.houseName} אין עדיין חיבור. מנהל מערכת מגדיר אותו בהגדרות, תחת אינטגרציות.
        </EmptyState>
      </Panel>
    );
  }

  return (
    <div className="space-y-5">
      {connection.mode === "MOCK" && (
        <p className="rounded-lg bg-info-soft px-4 py-2.5 text-[13.5px] text-info" role="status" data-testid="mock-banner">
          מצב סימולציה: שום דבר לא נשלח לביטספיריט האמיתי.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
        <Badge tone={connection.mode === "LIVE" ? "accent" : "neutral"}>{connection.mode === "MOCK" ? "סימולציה" : connection.mode === "TEST" ? "סביבת בדיקה" : "מערכת חיה"}</Badge>
        <span className="text-muted">
          חיבור: <span className="font-medium text-ink">{connection.mode === "MOCK" ? connection.host : `${CONNECTION_STATUS_LABEL[connection.status]} · ${connection.host}`}</span>
        </span>
        {link && (
          <span className="text-muted" data-testid="linked-sale">
            מכירה מקושרת:{" "}
            <span className="font-medium text-ink">
              {link.name ?? "ללא שם"}
              {link.number ? ` · מספר ${link.number}` : ""} · מזהה {link.externalId}
            </span>
          </span>
        )}
        {link && perms.sync && !data.activeRun && (
          <button type="button" className="inline-flex items-center gap-1 text-muted hover:text-ink" onClick={() => setUnlinkOpen(true)}>
            <Unlink className="size-3.5" />
            ניתוק
          </button>
        )}
        {canManageConnection && (
          <Link href="/settings/integrations" className="text-muted underline hover:text-ink">
            הגדרות החיבור
          </Link>
        )}
      </div>

      {data.blockers.length > 0 && (
        <div className="rounded-lg bg-warn-soft px-4 py-2.5 text-[13px] text-warn" role="status">
          <p className="font-semibold">אי אפשר לשלוח כרגע:</p>
          <ul className="list-inside list-disc">
            {data.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      )}

      {!link && (perms.sync ? <SaleLinkPanel overview={data} onLinked={() => void refresh()} /> : <Panel bodyClassName="p-5 text-[13.5px] text-muted">הקטלוג עדיין לא מקושר למכירה. קישור דורש הרשאת סנכרון.</Panel>)}

      {link && (
        <div className="card space-y-1.5 px-5 py-3" data-testid="auto-sync">
          <Checkbox
            label="סנכרון אוטומטי"
            checked={link.autoSync}
            disabled={!perms.sync || !perms.approve || busy === "auto"}
            onChange={(e) => {
              const on = e.target.checked;
              void act("auto", async () => (await api(`${base}/auto`, { method: "POST", json: { on } }), await refresh()));
            }}
          />
          <p className="text-[12.5px] text-muted">כל פריט שאושר עולה לבד, וכל שינוי מתעדכן תוך כדקה. פריט שיצא מהקטלוג, או עבר לקטלוג אחר, נמחק מביטספיריט (פריט שיש עליו הצעות לא ניתן למחיקה ויוסתר).</p>
          {link.autoPaused && (
            <p className="text-[13px] text-warn" role="status">
              הסנכרון האוטומטי מושהה: {link.autoPaused}
            </p>
          )}
        </div>
      )}

      <div className="card grid grid-cols-2 divide-x divide-rule sm:grid-cols-5" data-testid="sync-counts">
        <Stat label="מסונכרנים" tone="green" value={counts.synced} sub={`מתוך ${counts.total} לוטים`} />
        <Stat label="ממתינים" tone="accent" value={counts.pending} />
        <Stat label="נכשלו" tone="danger" value={counts.failed} />
        <Stat label="התנגשויות" tone="danger" value={counts.conflicts} />
        <Stat label="לא מוכנים" tone="warn" value={counts.notReady} />
      </div>

      {data.activeRun && <RunProgress run={data.activeRun} canSync={perms.sync} busy={busy} onAction={(action) => act(action, async () => void (await api(`/api/bidspirit/runs/${data.activeRun!.id}`, { method: "POST", json: { action } }), await refresh()))} />}
      {!data.activeRun && data.runs[0] && <LastRun run={data.runs[0]} removed={data.removed} />}

      <div className="flex flex-wrap items-center gap-2">
        {link && perms.sync && (
          <Button variant="primary" icon={<ArrowUpFromLine />} loading={sync.busy || (auto && onItsWay > 0)} disabled={!canRun || (!first && !waiting)} onClick={() => void sync.start({ kind: "CHANGES" })}>
            {auto && onItsWay ? `מסנכרן ${onItsWay} לוטים…` : first ? "העלאת הקטלוג לביטספיריט" : waiting ? `סנכרון כל השינויים (${waiting})` : "אין שינויים לסנכרון"}
          </Button>
        )}
        {link && perms.sync && retryable > 0 && !first && (
          <Button icon={<RotateCcw />} disabled={!canRun || sync.busy} onClick={() => void sync.start({ kind: "RETRY" })}>
            ניסיון חוזר לשנכשלו ({retryable})
          </Button>
        )}
        {perms.check && (
          <Button icon={<ListChecks />} loading={busy === "readiness"} onClick={() => act("readiness", async () => (await refresh(true), setTab("readiness")))}>
            בדיקת מוכנות
          </Button>
        )}
        {link && perms.check && (
          <Button
            icon={<ScanSearch />}
            loading={busy === "check"}
            disabled={!!data.activeRun}
            onClick={() =>
              act("check", async () => {
                const r = await api<{ checked: number; changed: number }>(`${base}/check`, { method: "POST", json: {} });
                toast.info(r.changed ? `${r.changed} פריטים שונו ישירות בביטספיריט` : `נבדקו ${r.checked} פריטים: לא נמצאו שינויים בביטספיריט`);
                await refresh();
              })
            }
          >
            בדיקת הבדלים מול ביטספיריט
          </Button>
        )}
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        label="תצוגות הסנכרון"
        items={[
          { value: "readiness", label: "מוכנות", count: counts.notReady },
          { value: "lots", label: "לוטים ושינויים", count: data.lots.length },
          { value: "history", label: "היסטוריה", count: data.runs.length },
        ]}
      />
      {tab === "readiness" && <Readiness data={data} />}
      {tab === "lots" && <Lots data={data} canRun={canRun} busy={sync.busy} onSync={(lotId) => void sync.start({ kind: "LOTS", lotIds: [lotId] })} onConflict={setConflict} />}
      {tab === "history" && <History runs={data.runs} />}

      {sync.dialog}
      <ConflictDialog
        lot={conflict}
        canApprove={data.perms.approve && canRun}
        onClose={() => setConflict(null)}
        onApprove={(approvals) => void sync.start({ kind: "LOTS", lotIds: [conflict!.lotId], approvals })}
      />
      <Dialog
        open={unlinkOpen}
        onClose={() => setUnlinkOpen(false)}
        title="ניתוק הקטלוג מהמכירה"
        width="sm"
        footer={
          <>
            <Button variant="danger" loading={busy === "unlink"} onClick={() => act("unlink", async () => (await api(`${base}/link`, { method: "DELETE" }), setUnlinkOpen(false), await refresh()))}>
              ניתוק
            </Button>
            <Button onClick={() => setUnlinkOpen(false)}>ביטול</Button>
          </>
        }
      >
        <p className="text-[13.5px] leading-relaxed text-ink-2">שום דבר לא נמחק בביטספיריט, וההיסטוריה נשמרת. קישור חדש יתחיל מהתחלה: פריטים שכבר קיימים שם יידרשו אישור לפני עדכון.</p>
      </Dialog>
    </div>
  );
}

function RunProgress({ run, canSync, busy, onAction }: { run: RunSummary; canSync: boolean; busy: string | null; onAction: (a: "resume" | "cancel") => void }) {
  const finished = run.done + run.failed + run.conflicts;
  return (
    <Panel title={`${RUN_KIND_LABEL[run.kind]} · ${RUN_STATUS_LABEL[run.status]}`} bodyClassName="space-y-3 p-5">
      <div data-testid="run-progress" className="space-y-3">
        <div className="flex items-center gap-3">
          <Progress value={finished} max={run.lots} className="h-2" />
          <span className="num shrink-0 text-[13px] font-semibold">
            {finished}/{run.lots}
          </span>
        </div>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted">
          <span>הושלמו: <span className="num">{run.done}</span></span>
          <span>בטיפול: <span className="num">{run.working}</span></span>
          <span>בתור: <span className="num">{run.pending}</span></span>
          <span>תמונות: <span className="num">{run.imagesDone}/{run.imagesTotal}</span></span>
          <span className={cn(run.failed + run.conflicts > 0 && "text-danger")}>שגיאות והתנגשויות: <span className="num">{run.failed + run.conflicts}</span></span>
        </p>
        {run.error && <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger">{run.error}</p>}
        <p className="text-[12.5px] text-muted">אפשר לסגור את המסך. הסנכרון ממשיך בשרת.</p>
        {canSync && (
          <div className="flex gap-2">
            {run.status === "NEEDS_ATTENTION" && (
              <Button variant="primary" icon={<RefreshCw />} loading={busy === "resume"} onClick={() => onAction("resume")}>
                המשך הסנכרון
              </Button>
            )}
            <Button loading={busy === "cancel"} onClick={() => onAction("cancel")}>
              עצירה
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}

function LastRun({ run, removed }: { run: RunSummary; removed: CatalogSyncOverview["removed"] }) {
  const s = run.summary as { remoteLots?: number; mappedLots?: number; missingRemote?: string[]; foreignRemote?: string[]; duplicateNumbers?: string[]; error?: string } | null;
  const notes = [
    s?.error && `בדיקת הקטלוג בסוף הסנכרון נכשלה: ${s.error}`,
    s?.missingRemote?.length && `פריטים שחסרים בביטספיריט: ${s.missingRemote.join(", ")}`,
    s?.foreignRemote?.length && `פריטים במכירה שלא מאבות: ${s.foreignRemote.join(", ")}`,
    s?.duplicateNumbers?.length && `מספרים כפולים בביטספיריט: ${s.duplicateNumbers.join(", ")}`,
    removed.length && `פריטים שהוסרו מהקטלוג באבות וממתינים להימחק מביטספיריט: ${removed.map((r) => r.number).join(", ")}`,
  ].filter(Boolean) as string[];
  return (
    <div className="text-[13px] text-muted" data-testid="last-run">
      <p>
        סנכרון אחרון: <span className="font-medium text-ink">{RUN_STATUS_LABEL[run.status]}</span> · {fmt.dateTime(run.createdAt)}
        {run.by ? ` · ${run.by}` : ""} · <span className="num">{run.done}</span> מתוך <span className="num">{run.lots}</span> לוטים
        {typeof s?.remoteLots === "number" && (
          <>
            {" "}
            · בביטספיריט <span className="num">{s.remoteLots}</span> פריטים
          </>
        )}
      </p>
      {notes.map((n) => (
        <p key={n} className="text-warn">
          {n}
        </p>
      ))}
    </div>
  );
}

function Readiness({ data }: { data: CatalogSyncOverview }) {
  const [type, setType] = useState("");
  const issues = data.lots.flatMap((l) => l.issues);
  const blocking = issues.filter((i) => i.blocking);
  const shown = (type ? issues.filter((i) => i.type === type) : blocking).slice(0, 500);
  const ready = data.counts.total - data.counts.notReady;
  return (
    <Panel bodyClassName="p-0">
      <div className="flex flex-wrap items-center gap-4 border-b border-rule px-5 py-3" data-testid="readiness-summary">
        <div className="min-w-48 flex-1">
          <p className="mb-1.5 text-[13.5px] font-medium">
            <span className="num">{ready}</span> מתוך <span className="num">{data.counts.total}</span> לוטים מוכנים
            {data.counts.notReady > 0 && !data.link?.firstSyncCompletedAt && !data.link?.autoSync && <span className="text-danger"> · ההעלאה הראשונה חסומה עד שכולם יהיו מוכנים</span>}
          </p>
          <Progress value={ready} max={data.counts.total} />
        </div>
        <Select aria-label="סינון לפי סוג תקלה" className="w-56" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">כל התקלות החוסמות ({blocking.length})</option>
          {data.issueTypes.map((t) => (
            <option key={t.type} value={t.type}>
              {t.label} ({t.count})
            </option>
          ))}
        </Select>
      </div>
      {shown.length === 0 ? (
        <EmptyState icon={<ListChecks />} title="אין תקלות">
          כל הלוטים עומדים בתנאי הפרסום.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-rule" data-testid="issues">
          {shown.map((i, n) => (
            <li key={`${i.lotId}-${n}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5 text-[13.5px]">
              <span className="num w-12 shrink-0 font-semibold">{i.lotNumber}</span>
              <span className="min-w-40 max-w-72 truncate">{i.title}</span>
              <Badge tone={i.blocking ? "warn" : "neutral"}>{data.issueTypes.find((t) => t.type === i.type)?.label ?? i.type}</Badge>
              <span className="min-w-48 flex-1 text-ink-2">{i.message}</span>
              <Link href={i.href} className="font-medium underline">
                לתיקון
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function Lots({ data, canRun, busy, onSync, onConflict }: { data: CatalogSyncOverview; canRun: boolean; busy: boolean; onSync: (lotId: string) => void; onConflict: (l: LotSyncView) => void }) {
  const [filter, setFilter] = useState("");
  const states = [...new Map(data.lots.map((l) => [l.state, l.stateLabel])).entries()];
  const shown = filter ? data.lots.filter((l) => l.state === filter) : data.lots;
  const started = !!data.link && data.runs.length > 0;
  return (
    <Panel bodyClassName="p-0">
      <div className="border-b border-rule px-5 py-2.5">
        <Select aria-label="סינון לפי מצב" className="w-56" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">כל המצבים</option>
          {states.map(([s, label]) => (
            <option key={s} value={s}>
              {label}
            </option>
          ))}
        </Select>
      </div>
      <ul className="divide-y divide-rule">
        {shown.map((l) => (
          <li key={l.lotId} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-5 py-3 text-[13.5px]" data-testid={`lot-row-${l.lotNumber}`}>
            <span className="num w-12 shrink-0 font-semibold">{l.lotNumber}</span>
            <div className="min-w-48 flex-1">
              <Link href={`/lots/${l.lotId}`} className="font-medium hover:underline">
                {l.title}
              </Link>
              <p className="text-[12.5px] text-muted">
                <span className="num">{l.images}</span> תמונות{l.books > 1 && <> · לוט של <span className="num">{l.books}</span> ספרים</>}
                {l.externalId && <> · מזהה בביטספיריט <span className="num">{l.externalId}</span></>}
              </p>
              {l.changes.length > 0 && l.state !== "SYNCED" && <p className="text-[12.5px] text-accent-2">{l.changes.join(" · ")}</p>}
              {l.error && <p className="text-[12.5px] text-danger">{l.error}</p>}
              {l.issues.filter((i) => !i.blocking && i.type === "COVER").map((i) => (
                <p key={i.message} className="text-[12.5px] text-warn">
                  {i.message}
                </p>
              ))}
              {l.state !== "SYNCED" && l.state !== "SYNCING" && l.issues.some((i) => i.blocking) && (
                <p className="text-[12.5px] text-warn">
                  {[...new Set(l.issues.filter((i) => i.blocking).map((i) => i.message))].slice(0, 3).join(" · ")}
                </p>
              )}
            </div>
            <SyncStateBadge state={l.state} label={l.stateLabel} />
            {l.state === "CONFLICT" ? (
              <Button size="sm" onClick={() => onConflict(l)}>
                בדיקה
              </Button>
            ) : (
              <Button size="sm" loading={l.state === "SYNCING"} disabled={!canRun || !started || !l.canSync || busy} onClick={() => onSync(l.lotId)}>
                {l.state === "SYNCING" ? "מסנכרן" : l.state === "ERROR" ? "ניסיון חוזר" : "סנכרון"}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function History({ runs }: { runs: RunSummary[] }) {
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  async function toggle(id: string) {
    if (open === id) return setOpen(null);
    setOpen(id);
    setDetail(null);
    try {
      setDetail(await api<RunDetail>(`/api/bidspirit/runs/${id}`));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }
  if (!runs.length) return <Panel bodyClassName="p-5 text-[13.5px] text-muted">עוד לא בוצע סנכרון.</Panel>;
  return (
    <Panel bodyClassName="divide-y divide-rule p-0">
      {runs.map((r) => (
        <div key={r.id}>
          <button type="button" onClick={() => void toggle(r.id)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-start text-[13.5px] hover:bg-stone-2" aria-expanded={open === r.id}>
            {open === r.id ? <ChevronDown className="size-4" /> : <ChevronLeft className="size-4" />}
            <span className="font-medium">{RUN_KIND_LABEL[r.kind]}</span>
            <span className="text-muted">{fmt.dateTime(r.createdAt)}</span>
            <span className="text-muted">{r.by ?? ""}</span>
            <span className="ms-auto">
              <span className="num">{r.done}</span>/<span className="num">{r.lots}</span> · {RUN_STATUS_LABEL[r.status]}
            </span>
          </button>
          {open === r.id && detail?.id === r.id && (
            <ul className="space-y-1 bg-stone-2 px-5 py-3 text-[12.5px]">
              {detail.items.map((i) => (
                <li key={i.lotId} className="flex flex-wrap gap-x-3">
                  <span className="num w-10 font-semibold">{i.lotNumber}</span>
                  <span className="max-w-64 truncate">{i.title}</span>
                  <span className={cn(i.status === "FAILED" || i.status === "CONFLICT" ? "text-danger" : "text-muted")}>
                    {ITEM_STATUS_LABEL[i.status]}
                    {i.action === "CREATE" ? " · נוצר" : i.action === "UPDATE" ? " · עודכן" : i.action === "HIDE" ? " · הוסתר" : ""}
                  </span>
                  <span className="text-muted">{i.changes.join(", ")}</span>
                  {i.externalId && <span className="num text-muted">מזהה {i.externalId}</span>}
                  {i.error && <span className="w-full ps-13 text-danger">{i.error}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </Panel>
  );
}
