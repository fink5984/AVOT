"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, CheckCircle2, CloudOff, Loader2, Send, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RichTextEditor } from "@/components/ui/rich-text";
import { useToast } from "@/components/ui/toast";
import { ApiError, api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { FIELD_DECISION_LABEL, FIELD_LABEL, PORTAL_STATUS_LABEL, type ChangeStatus } from "@/lib/consignor-change-labels";
import { mergeSegments, plainText, segmentsFor, type Segment } from "@/lib/rich-text";
import { fmt } from "@/i18n";
import { portalBusy } from "@/components/portal/portal-live";
import { DiffLegend, DiffView } from "@/components/consignor-changes/diff-view";
import { FormattedText } from "@/components/ui/rich-text";
import type { PortalBook } from "@/server/services/consignor-portal";

type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved"; at: string } | { kind: "error"; message: string; fatal: boolean };

const AUTOSAVE_MS = 1200;

/** A one-line field that grows with its text, so a long headline is always shown and edited in full (no inner scrolling). */
function GrowTextarea({ value, onChange, maxLength, label, className }: { value: string; onChange: (v: string) => void; maxLength: number; label: string; className?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, []);
  useEffect(() => {
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [value, fit]);
  return <textarea ref={ref} value={value} rows={1} maxLength={maxLength} dir="rtl" aria-label={label} onChange={(e) => onChange(e.target.value.replace(/\n/g, " "))} className={className} />;
}

/*
 * The consignor's editing area. Every change is saved straight into the BOOK (autosave): the book itself changes, so every
 * screen shows the same text at once, an approved book returns to "בבדיקה", and the editors see who changed what. Approval:
 * the consignor may approve ("אישור") - or an editor does. Staff changes (text, approval, photos) arrive here by themselves
 * (PortalLive): while something is unsaved the incoming text waits, and then replaces the screen's text.
 */
export function PortalBookEditor({ data }: { data: PortalBook }) {
  const router = useRouter();
  const toast = useToast();
  const [headline, setHeadline] = useState(data.official.headline ?? "");
  const [desc, setDesc] = useState<Segment[]>(() => segmentsFor(data.official.description, data.official.format));
  const [version, setVersion] = useState(data.officialVersion);
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [busy, setBusy] = useState<"approve" | "cancel" | null>(null);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflight = useRef<Promise<void> | null>(null);
  const latest = useRef({ headline, desc, version });
  latest.current = { headline, desc, version };
  // the live refresh (PortalLive) waits while something is unsaved or being saved
  useEffect(() => {
    portalBusy.current = save.kind === "saving" || dirty.current;
  });
  useEffect(() => () => void (portalBusy.current = false), []);

  // new data from the server (an editor changed the text / the approval): adopt it unless something here is unsaved
  useEffect(() => {
    if (dirty.current || inflight.current) return;
    const mine = latest.current;
    const same = (data.official.headline ?? "") === mine.headline.trim() && JSON.stringify(mergeSegments(segmentsFor(data.official.description, data.official.format))) === JSON.stringify(mergeSegments(mine.desc).filter((s) => s.t));
    latest.current.version = data.officialVersion;
    setVersion(data.officialVersion);
    if (!same) {
      setHeadline(data.official.headline ?? "");
      setDesc(segmentsFor(data.official.description, data.official.format));
    }
  }, [data.officialVersion, data.official.headline, data.official.description, data.official.format]);

  /** Saves what is on screen into the book (one save at a time; a change made during a save is saved right after). */
  const flush = useCallback(async (): Promise<void> => {
    if (inflight.current) await inflight.current.catch(() => undefined);
    if (!dirty.current) return;
    dirty.current = false;
    const { headline: h, desc: d, version: v } = latest.current;
    const segs = mergeSegments(d);
    setSave({ kind: "saving" });
    const run = (async () => {
      try {
        const r = await api<{ detailsVersion: number; savedAt: string }>(`/api/portal/books/${data.book.id}/text`, {
          method: "PUT",
          json: { headline: h, description: plainText(segs), format: segs, expectedVersion: v },
        });
        latest.current.version = r.detailsVersion;
        setVersion(r.detailsVersion);
        setSave({ kind: "saved", at: r.savedAt });
      } catch (e) {
        const code = e instanceof ApiError ? ((e.details as { code?: string } | undefined)?.code ?? e.code) : "";
        const fatal = ["STALE_DETAILS", "AI_ACTIVE", "NOT_FOUND"].includes(code) || (e instanceof ApiError && (e.status === 404 || e.status === 409));
        if (!fatal) dirty.current = true;
        setSave({ kind: "error", message: errorMessage(e), fatal });
        throw e;
      } finally {
        inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, [data.book.id]);

  const schedule = useCallback(() => {
    dirty.current = true;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush().catch(() => undefined), AUTOSAVE_MS);
  }, [flush]);

  // unsaved typing is not lost by closing the tab without warning
  useEffect(() => {
    const onLeave = (e: BeforeUnloadEvent) => {
      if (dirty.current || inflight.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, []);

  /** "אישור": approves the book exactly as it is now (what is on screen is saved first) */
  async function approveNow() {
    if (!window.confirm("לאשר את הכותרת והתיאור כפי שהם עכשיו?\nהספר יסומן כמאושר על ידיכם, וצוות אבות יראה זאת.")) return;
    if (timer.current) clearTimeout(timer.current);
    setBusy("approve");
    try {
      await flush();
      await api(`/api/portal/books/${data.book.id}/approve`, { method: "POST", json: { expectedVersion: latest.current.version } });
      toast.success("הספר אושר");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function cancelRequest(id: string) {
    if (!window.confirm("לבטל את הבקשה? אפשר יהיה להמשיך לערוך את הספר.")) return;
    setBusy("cancel");
    try {
      await api(`/api/portal/books/${data.book.id}/requests/${id}/cancel`, { method: "POST" });
      toast.success("הבקשה בוטלה. אפשר להמשיך לערוך.");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  /* ───────── a viewing-only account: the official text, nothing to change ───────── */
  if (data.readOnly) return <OfficialText text={data.official} />;

  /* ───────── an older request is still waiting (sent before direct editing): read-only until it is handled ───────── */
  if (data.open) {
    const o = data.open;
    return (
      <section className="card overflow-hidden" data-testid="portal-locked">
        <div className="flex flex-wrap items-center gap-2 border-b border-rule bg-accent-soft/60 px-5 py-3">
          <Send className="size-4 text-accent-2" />
          <h2 className="text-[15px] font-semibold">{PORTAL_STATUS_LABEL[o.status]}</h2>
          <span className="text-[12.5px] text-muted">
            נשלח <span className="num">{fmt.dateTime(new Date(o.submittedAt))}</span>
          </span>
        </div>
        <div className="space-y-4 px-5 py-4">
          <p className="text-[13.5px] text-ink-2">
            {o.status === "SUBMITTED" ? "בקשה שנשלחה בעבר ממתינה לבדיקה של צוות אבות. אפשר לבטל אותה ולהמשיך לערוך ישירות." : "צוות אבות בודק כעת את הבקשה שנשלחה. תוכלו לראות כאן את ההחלטה כשתתקבל."}
          </p>
          <DiffLegend />
          {(["headline", "description"] as const).map((f) =>
            o.changedFields.includes(f) ? (
              <div key={f} className="space-y-1.5">
                <h3 className="text-[13px] font-semibold text-muted">{FIELD_LABEL[f]}</h3>
                <div className="rounded-md border border-rule bg-stone-2/60 px-4 py-3">
                  <DiffView before={f === "headline" ? { text: o.base.headline } : { text: o.base.description, segs: o.base.format }} after={f === "headline" ? { text: o.proposed.headline } : { text: o.proposed.description, segs: o.proposed.format }} single={f === "headline"} />
                </div>
              </div>
            ) : null,
          )}
          {o.status === "SUBMITTED" && (
            <Button icon={<Undo2 />} loading={busy === "cancel"} onClick={() => void cancelRequest(o.id)}>
              ביטול הבקשה והמשך עריכה
            </Button>
          )}
        </div>
      </section>
    );
  }

  /* ───────── from the sale day, or sold: read only ───────── */
  if (data.sale.locked) return <OfficialText text={data.official} />;

  /* ───────── editing ───────── */
  const approved = data.approval.approved;
  return (
    <section className="card overflow-hidden" data-testid="portal-editor">
      <div className="flex flex-wrap items-center gap-2 border-b border-rule px-5 py-3">
        <h2 className="text-[15px] font-semibold">הכותרת והתיאור בקטלוג</h2>
        <SaveIndicator state={save} />
      </div>
      <div className="space-y-5 px-5 py-4">
        <label className="block">
          <span className="mb-1.5 block text-[13px] font-semibold text-ink-2">כותרת קטלוגית</span>
          <GrowTextarea
            value={headline}
            onChange={(v) => {
              setHeadline(v);
              schedule();
            }}
            maxLength={500}
            label="כותרת קטלוגית"
            className="block w-full resize-none overflow-hidden rounded-md border border-rule-strong bg-paper px-4 py-3 text-[20px] font-semibold leading-snug shadow-card outline-none focus:border-ink/60 focus:ring-[3px] focus:ring-ink/8"
          />
        </label>
        <div>
          <span className="mb-1.5 block text-[13px] font-semibold text-ink-2">תיאור קטלוגי</span>
          <RichTextEditor
            value={desc}
            onChange={(segs) => {
              setDesc(segs);
              schedule();
            }}
            rows={9}
            grow
            maxLength={20000}
            aria-label="תיאור קטלוגי"
            placeholder="תיאור הספר בקטלוג"
          />
          <p className="mt-1 text-[12px] text-muted">אפשר לסמן מילים ולהדגיש אותן (Ctrl+B). כל שינוי נשמר מיד בספר עצמו ומופיע אצל כולם. כל שינוי מחזיר את הספר למצב ממתין לבדיקה, עד לאישור.</p>
        </div>

        <div className="space-y-3 border-t border-rule pt-4" data-testid="portal-actions-self">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              size="lg"
              icon={<CheckCircle2 />}
              loading={busy === "approve"}
              disabled={!!busy || approved || !!data.approveBlock || data.aiBusy || save.kind === "saving" || (save.kind === "error" && save.fatal)}
              onClick={() => void approveNow()}
              data-testid="portal-approve"
            >
              {approved ? "מאושר" : "אישור"}
            </Button>
          </div>
          <p className="text-[12.5px] text-muted">
            <b>אישור</b> מסמן שהכותרת והתיאור, כפי שהם עכשיו, מאושרים על ידיכם. גם צוות אבות יכול לאשר אותם.
          </p>
          {data.approveBlock && (
            <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-[#6b4105]" role="status" data-testid="portal-approve-block">
              {data.approveBlock}
            </p>
          )}
          {data.aiBusy && (
            <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-[#6b4105]" role="status">
              מתבצעת כעת פעולת AI על הספר. אפשר לערוך ולאשר אחרי שתסתיים.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

function SaveIndicator({ state }: { state: SaveState }) {
  const router = useRouter();
  if (state.kind === "idle") return null;
  if (state.kind === "saving")
    return (
      <span className="ms-auto inline-flex items-center gap-1 text-[12.5px] text-muted" role="status">
        <Loader2 className="size-3.5 animate-spin" /> שומר…
      </span>
    );
  if (state.kind === "saved")
    return (
      <span className="ms-auto inline-flex items-center gap-1 text-[12.5px] text-green-2" role="status" data-testid="portal-saved">
        <Check className="size-3.5" /> נשמר בספר · <span className="num">{fmt.dateTime(new Date(state.at))}</span>
      </span>
    );
  return (
    <span className={cn("ms-auto inline-flex flex-wrap items-center gap-1 text-[12.5px] text-danger")} role="alert">
      <CloudOff className="size-3.5" /> שגיאה בשמירה: {state.message}
      {state.fatal && (
        <button type="button" className="ms-1 font-medium underline" onClick={() => router.refresh()}>
          רענון
        </button>
      )}
    </span>
  );
}

/** Past requests of the book, as the consignor sees them (status, dates, decision per field, reason). */
export function PortalHistory({ history }: { history: PortalBook["history"] }) {
  if (!history.length) return null;
  return (
    <section className="card overflow-hidden">
      <h2 className="border-b border-rule px-5 py-3 text-[15px] font-semibold">שינויים קודמים</h2>
      <ul className="divide-y divide-rule">
        {history.map((h) => (
          <li key={h.id} className="px-5 py-3 text-[13px]" data-testid="portal-history-item">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn("font-semibold", h.status === "REJECTED" ? "text-danger" : h.status === "CANCELLED" ? "text-muted" : "text-green-2")}>{PORTAL_STATUS_LABEL[h.status as ChangeStatus]}</span>
              <span className="text-muted">
                נשלח <span className="num">{fmt.dateTime(new Date(h.submittedAt))}</span>
                {h.decidedAt && (
                  <>
                    {" "}
                    · עודכן <span className="num">{fmt.dateTime(new Date(h.decidedAt))}</span>
                  </>
                )}
              </span>
            </div>
            {h.decision && (
              <div className="mt-1 text-ink-2">
                {Object.entries(h.decision)
                  .map(([f, d]) => `${FIELD_LABEL[f] ?? f}: ${FIELD_DECISION_LABEL[d] ?? d}`)
                  .join(" · ")}
              </div>
            )}
            {h.rejectionReason && <div className="mt-1 text-muted">הערת הצוות: {h.rejectionReason}</div>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The official text, read-only (shown beside a locked request). */
export function OfficialText({ text }: { text: PortalBook["official"] }) {
  return (
    <section className="card overflow-hidden">
      <h2 className="border-b border-rule px-5 py-3 text-[15px] font-semibold">הנוסח הרשמי כעת</h2>
      <div className="space-y-3 px-5 py-4">
        <p className="text-[15px] font-semibold">{text.headline ?? <span className="text-faint">ללא כותרת</span>}</p>
        {text.description ? <FormattedText segments={segmentsFor(text.description, text.format)} className="whitespace-pre-line text-[14px] leading-relaxed text-ink-2" /> : <p className="text-faint">ללא תיאור</p>}
      </div>
    </section>
  );
}


/** "מצב התוכן הקטלוגי": one quiet line under the book's title - where the approval stands (the same state the staff see). */
export function PortalStatusBar({ data }: { data: PortalBook }) {
  const a = data.approval;
  return (
    <section className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-rule bg-paper px-4 py-3 text-[13px]" data-testid="portal-status" aria-label="מצב התוכן הקטלוגי">
      <span className="font-semibold text-ink">מצב התוכן הקטלוגי</span>
      {a.approved ? (
        <span className="inline-flex items-center gap-1 rounded bg-green-soft px-2 py-0.5 text-[12px] font-medium text-green-2" data-testid="portal-approval">
          <CheckCircle2 className="size-3.5" /> מאושר{a.approvedAt ? ` · ${fmt.dateTime(new Date(a.approvedAt))}` : ""}
        </span>
      ) : (
        <span className="rounded bg-warn-soft px-2 py-0.5 text-[12px] font-medium text-warn" data-testid="portal-approval">
          ממתין לבדיקה ולאישור
        </span>
      )}
      {!data.readOnly && <span className="text-muted">השינויים נשמרים בספר עצמו, ונראים אצל כולם מיד.</span>}
    </section>
  );
}
