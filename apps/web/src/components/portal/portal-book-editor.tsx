"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Check, CheckCircle2, CloudOff, Eye, EyeOff, Loader2, RotateCcw, Save, Send, Undo2 } from "lucide-react";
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
 * The consignor's editing area. Every change is autosaved into the consignor's DRAFT (never the official text, never a
 * request). "שליחת השינויים לאישור" first saves what is on screen, then freezes it into a request; from then on the text
 * is locked until an editor decides, or until the consignor withdraws it (possible only before handling started).
 */
export function PortalBookEditor({ data }: { data: PortalBook }) {
  const router = useRouter();
  const toast = useToast();
  const start = data.draft ?? data.official;
  const [headline, setHeadline] = useState(start.headline ?? "");
  const [desc, setDesc] = useState<Segment[]>(() => segmentsFor(start.description, start.format));
  const [revision, setRevision] = useState<number | null>(data.draft?.revision ?? null);
  const [save, setSave] = useState<SaveState>(data.draft ? { kind: "saved", at: data.draft.updatedAt } : { kind: "idle" });
  const [busy, setBusy] = useState<"submit" | "discard" | "cancel" | "draft" | "approve" | null>(null);
  const [override, setOverride] = useState(false);
  const [preview, setPreview] = useState(false);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflight = useRef<Promise<number | null> | null>(null);
  const latest = useRef({ headline, desc, revision });
  latest.current = { headline, desc, revision };
  // the live refresh (PortalLive) waits while something is unsaved or being saved
  useEffect(() => {
    portalBusy.current = save.kind === "saving" || dirty.current;
  });
  useEffect(() => () => void (portalBusy.current = false), []);
  const base = data.draft?.base ?? data.official;

  /** Saves what is on screen (one save at a time; a change made during a save is saved right after). */
  const flush = useCallback(async (): Promise<number | null> => {
    if (inflight.current) await inflight.current.catch(() => null);
    if (!dirty.current) return latest.current.revision;
    dirty.current = false;
    const { headline: h, desc: d, revision: rev } = latest.current;
    const segs = mergeSegments(d);
    setSave({ kind: "saving" });
    const run = (async () => {
      try {
        const r = await api<{ revision: number; updatedAt: string }>(`/api/portal/books/${data.book.id}/draft`, {
          method: "PUT",
          json: { headline: h, description: plainText(segs), format: segs, revision: rev, ...(rev === null ? { seen: data.official } : {}) },
        });
        latest.current.revision = r.revision;
        setRevision(r.revision);
        setSave({ kind: "saved", at: r.updatedAt });
        return r.revision;
      } catch (e) {
        const code = e instanceof ApiError ? ((e.details as { code?: string } | undefined)?.code ?? e.code) : "";
        const fatal = ["STALE_DRAFT", "OFFICIAL_CHANGED", "LOCKED", "NOT_FOUND"].includes(code) || (e instanceof ApiError && (e.status === 404 || e.status === 409));
        if (!fatal) dirty.current = true;
        setSave({ kind: "error", message: errorMessage(e), fatal });
        throw e;
      } finally {
        inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, [data.book.id, data.official]);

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

  const current = { headline: headline.trim() || null, description: plainText(desc).trim() || null, format: mergeSegments(desc) };
  const changed = headline.trim() !== (base.headline ?? "") || plainText(desc).trim() !== (base.description ?? "") || JSON.stringify(mergeSegments(segmentsFor(base.description, base.format))) !== JSON.stringify(mergeSegments(desc).filter((s) => s.t));

  async function submit() {
    if (timer.current) clearTimeout(timer.current);
    setBusy("submit");
    try {
      const rev = await flush();
      if (rev === null) {
        toast.error("לא בוצעו שינויים לעומת הנוסח הרשמי, ולכן אין מה לשלוח.");
        return;
      }
      await api(`/api/portal/books/${data.book.id}/submit`, { method: "POST", json: { revision: rev } });
      toast.success("השינויים נשלחו לאישור");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  /** "שמירה כטיוטה": saves what is on screen into the separate draft; the official text and an existing approval stay as they are */
  async function saveDraftNow() {
    if (timer.current) clearTimeout(timer.current);
    setBusy("draft");
    try {
      await flush();
      toast.success("הטיוטה נשמרה. הנוסח הרשמי לא השתנה.");
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  /** "אישור סופי" (ניהול עצמאי): the latest text becomes the official text and the details are approved - no request to the staff */
  async function approveNow() {
    if (!window.confirm("לאשר סופית את הכותרת והתיאור?\nהנוסח יתעדכן מיד בקטלוג, והפרטים יסומנו כמאושרים על ידיכם, ללא אישור נוסף של צוות אבות.")) return;
    if (timer.current) clearTimeout(timer.current);
    setBusy("approve");
    try {
      const rev = await flush().catch(() => latest.current.revision);
      const segs = mergeSegments(latest.current.desc);
      await api(`/api/portal/books/${data.book.id}/approve`, {
        method: "POST",
        json: { headline: latest.current.headline, description: plainText(segs), format: segs, revision: rev, seen: data.official, overrideOfficial: override },
      });
      dirty.current = false;
      toast.success("הנוסח אושר סופית ועודכן בקטלוג");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
      const code = e instanceof ApiError ? ((e.details as { code?: string } | undefined)?.code ?? e.code) : "";
      if (["OFFICIAL_CHANGED", "STALE_DRAFT", "STALE_DETAILS", "OFFICIAL_CHANGED_SINCE_DRAFT"].includes(code)) router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function discard() {
    if (!window.confirm("לבטל את כל השינויים בטיוטה ולחזור לנוסח הרשמי?")) return;
    if (timer.current) clearTimeout(timer.current);
    dirty.current = false;
    setBusy("discard");
    try {
      await inflight.current?.catch(() => null);
      await api(`/api/portal/books/${data.book.id}/draft`, { method: "DELETE" });
      setHeadline(data.official.headline ?? "");
      setDesc(segmentsFor(data.official.description, data.official.format));
      setRevision(null);
      latest.current.revision = null;
      setSave({ kind: "idle" });
      toast.success("חזרתם לנוסח הרשמי");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function cancelRequest(id: string) {
    if (!window.confirm("לבטל את השליחה? השינויים יחזרו לטיוטה שלכם ותוכלו להמשיך לערוך ולשלוח שוב.")) return;
    setBusy("cancel");
    try {
      await api(`/api/portal/books/${data.book.id}/requests/${id}/cancel`, { method: "POST" });
      toast.success("השליחה בוטלה. אפשר להמשיך לערוך.");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  /* ───────── a request is waiting: read-only ───────── */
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
            {o.status === "SUBMITTED"
              ? "השינויים ממתינים לבדיקה של צוות אבות. עד ההחלטה הנוסח הרשמי נשאר כפי שהיה. אפשר לבטל את השליחה ולהמשיך לערוך, כל עוד הבדיקה לא התחילה."
              : "צוות אבות כבר בודק את השינויים, ולכן אי אפשר לשנות אותם כעת. תוכלו לראות כאן את ההחלטה כשתתקבל."}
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
              ביטול השליחה והמשך עריכה
            </Button>
          )}
        </div>
      </section>
    );
  }

  /* ───────── editing ───────── */
  return (
    <section className="card overflow-hidden" data-testid="portal-editor">
      <div className="flex flex-wrap items-center gap-2 border-b border-rule px-5 py-3">
        <h2 className="text-[15px] font-semibold">הכותרת והתיאור בקטלוג</h2>
        <SaveIndicator state={save} />
      </div>
      <div className="space-y-5 px-5 py-4">
        {data.draft?.officialChanged && !data.selfManaged && (
          <div className="flex gap-2 rounded-md bg-warn-soft px-3 py-2 text-[13px] text-[#6b4105]">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            צוות אבות עדכן את הנוסח הרשמי מאז שהתחלתם לערוך. הטיוטה שלכם נשמרה כפי שהיא; בעת הבדיקה ישוו אותה גם לנוסח העדכני.
          </div>
        )}
        {data.draft?.officialChanged && data.selfManaged && (
          <div className="space-y-3 rounded-md border border-warn/40 bg-warn-soft px-4 py-3 text-[13px] text-[#6b4105]" role="alert" data-testid="portal-conflict">
            <div className="flex gap-2 font-medium">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              הנוסח הרשמי של הספר עודכן מאז שהתחלתם לערוך (על ידי צוות אבות). בדקו מה השתנה לפני שתאשרו, כדי לא לדרוס את העדכון בטעות.
            </div>
            <DiffLegend />
            {data.draft.base.headline !== data.official.headline && (
              <div>
                <div className="mb-1 text-[12px] font-semibold">כותרת: מהנוסח שהתחלתם ממנו אל הנוסח הרשמי העדכני</div>
                <DiffView before={{ text: data.draft.base.headline }} after={{ text: data.official.headline }} single />
              </div>
            )}
            <div>
              <div className="mb-1 text-[12px] font-semibold">תיאור: מהנוסח שהתחלתם ממנו אל הנוסח הרשמי העדכני</div>
              <DiffView before={{ text: data.draft.base.description, segs: data.draft.base.format }} after={{ text: data.official.description, segs: data.official.format }} />
            </div>
            <label className="flex cursor-pointer items-start gap-2 font-medium text-ink">
              <input type="checkbox" className="mt-0.5 size-4 accent-[var(--color-ink)]" checked={override} onChange={(e) => setOverride(e.target.checked)} data-testid="portal-override" />
              בדקתי את הנוסח הרשמי העדכני, ואני מאשר/ת שהנוסח שלי יחליף אותו
            </label>
          </div>
        )}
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
          <p className="mt-1 text-[12px] text-muted">אפשר לסמן מילים ולהדגיש אותן (Ctrl+B). השינויים נשמרים אוטומטית כטיוטה נפרדת.</p>
        </div>

        {changed && (
          <div className="rounded-md border border-rule">
            <button type="button" onClick={() => setPreview((v) => !v)} className="flex w-full items-center gap-2 px-4 py-2.5 text-[13px] font-medium text-ink-2 hover:bg-stone-2">
              {preview ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              {preview ? "הסתרת ההשוואה" : "מה שיניתי לעומת הנוסח הרשמי"}
            </button>
            {preview && (
              <div className="space-y-3 border-t border-rule px-4 py-3">
                <DiffLegend />
                <div>
                  <div className="mb-1 text-[12px] font-semibold text-muted">כותרת</div>
                  <DiffView before={{ text: base.headline }} after={{ text: current.headline }} single />
                </div>
                <div>
                  <div className="mb-1 text-[12px] font-semibold text-muted">תיאור</div>
                  <DiffView before={{ text: base.description, segs: base.format }} after={{ text: current.description, segs: current.format }} />
                </div>
              </div>
            )}
          </div>
        )}

        {data.selfManaged ? (
          <div className="space-y-3 border-t border-rule pt-4" data-testid="portal-actions-self">
            <div className="flex flex-wrap items-center gap-3">
              <Button size="lg" icon={<Save />} loading={busy === "draft"} disabled={!!busy || (save.kind === "error" && save.fatal)} onClick={() => void saveDraftNow()} data-testid="portal-save-draft">
                שמירה כטיוטה
              </Button>
              <Button
                variant="primary"
                size="lg"
                icon={<CheckCircle2 />}
                loading={busy === "approve"}
                disabled={!!busy || !!data.approveBlock || data.aiBusy || (!!data.draft?.officialChanged && !override) || (save.kind === "error" && save.fatal)}
                onClick={() => void approveNow()}
                data-testid="portal-approve"
              >
                אישור סופי
              </Button>
              {(revision !== null || changed) && (
                <Button icon={<RotateCcw />} loading={busy === "discard"} disabled={!!busy} onClick={() => void discard()}>
                  חזרה לנוסח הרשמי
                </Button>
              )}
            </div>
            <p className="text-[12.5px] text-muted">
              <b>שמירה כטיוטה</b> שומרת את השינויים בנפרד, בלי לשנות את הנוסח הרשמי או אישור קיים. <b>אישור סופי</b> מעדכן את הנוסח הרשמי בקטלוג ומסמן את הפרטים כמאושרים על ידיכם, ללא אישור נוסף של צוות אבות. אפשר לאשר גם בלי לשנות דבר.
            </p>
            {data.approveBlock && (
              <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-[#6b4105]" role="status" data-testid="portal-approve-block">
                {data.approveBlock}
              </p>
            )}
            {data.aiBusy && (
              <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-[#6b4105]" role="status">
                מתבצעת כעת פעולת AI על הספר. אפשר לאשר סופית אחרי שתסתיים.
              </p>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3 border-t border-rule pt-4">
            <Button variant="primary" size="lg" icon={<Send />} loading={busy === "submit"} disabled={!!busy || !changed || (save.kind === "error" && save.fatal)} onClick={() => void submit()} data-testid="portal-submit">
              שליחת השינויים לאישור
            </Button>
            {(revision !== null || changed) && (
              <Button icon={<RotateCcw />} loading={busy === "discard"} disabled={!!busy} onClick={() => void discard()}>
                חזרה לנוסח הרשמי
              </Button>
            )}
            <span className="text-[12.5px] text-muted">{changed ? "עד השליחה והאישור, הנוסח הרשמי בקטלוג לא משתנה." : "עדיין לא בוצעו שינויים."}</span>
          </div>
        )}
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
        <Check className="size-3.5" /> נשמר בטיוטה · <span className="num">{fmt.dateTime(new Date(state.at))}</span>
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


/** "מצב עריכת התוכן והאישור": one quiet line under the book's title - how the text is managed and where the approval stands. */
export function PortalStatusBar({ data }: { data: PortalBook }) {
  const a = data.approval;
  return (
    <section className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-rule bg-paper px-4 py-3 text-[13px]" data-testid="portal-status" aria-label="מצב עריכת התוכן והאישור">
      <span className="font-semibold text-ink">מצב התוכן הקטלוגי</span>
      {data.selfManaged ? (
        <span className="rounded bg-info-soft px-2 py-0.5 text-[12px] font-medium text-info" data-testid="portal-mode">
          ניהול עצמאי: אתם עורכים ומאשרים
        </span>
      ) : (
        <span className="rounded bg-stone px-2 py-0.5 text-[12px] font-medium text-ink-2" data-testid="portal-mode">
          שינויים נשלחים לאישור צוות אבות
        </span>
      )}
      {a.approved ? (
        <span className="inline-flex items-center gap-1 rounded bg-green-soft px-2 py-0.5 text-[12px] font-medium text-green-2" data-testid="portal-approval">
          <CheckCircle2 className="size-3.5" /> מאושר{a.approvedAt ? ` · ${fmt.dateTime(new Date(a.approvedAt))}` : ""}
        </span>
      ) : (
        <span className="rounded bg-warn-soft px-2 py-0.5 text-[12px] font-medium text-warn" data-testid="portal-approval">
          {data.selfManaged ? "ממתין לאישור שלכם" : "טרם אושר"}
        </span>
      )}
      {a.approved && a.draftPending && (
        <span className="text-warn" data-testid="portal-draft-pending">
          הספר מאושר, אך קיימת טיוטה שטרם אושרה. הנוסח המאושר הוא הנוסח הרשמי עד שתאשרו את הטיוטה.
        </span>
      )}
      {!a.approved && a.draftPending && !data.selfManaged && <span className="text-muted">יש טיוטה שטרם נשלחה לאישור.</span>}
    </section>
  );
}
