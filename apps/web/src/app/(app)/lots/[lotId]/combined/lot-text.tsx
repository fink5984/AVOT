"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Check, History, RotateCcw, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { RichTextEditor } from "@/components/ui/rich-text";
import { useToast } from "@/components/ui/toast";
import { fmt } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { hasFormatting, mergeSegments, plainText, segmentsFor, type Segment } from "@/lib/rich-text";
import { EnglishText, LanguageSwitch, type TextLanguage } from "@/components/english-text";
import type { LotAiRunSummary } from "@/server/services/lot-ai";

interface AiState {
  descriptionNeedsUpdate: boolean;
  appliedBasedOnOlderComposition: boolean;
  appliedRunId: string | null;
  available: boolean;
  unapproved: { itemId: string; inventoryNumber: string; title: string }[];
  settings: { provider: string; model: string } | null;
  runs: LotAiRunSummary[];
}

/**
 * "פרטי הלוט": the ONE place of a combined lot's catalog title and description - written by hand or by AI, formatted as a
 * book's text is (bold / underline / colour), reviewed and approved here. "יצירת תיאור משותף ב-AI" writes straight into these
 * fields (the older text stays in the version history); the lot then waits here for review and approval. The text lives on the LOT
 * only - it is never copied into the books. Any saved change ends an earlier approval.
 */
export function LotTextPanel({
  lotId,
  title,
  description,
  descriptionFormat,
  canEdit,
  lockNote,
  canApprove,
  approved,
  approvedNote,
  hash,
  block,
  canGenerate,
  initialNeedsUpdate,
  fromAi,
  english,
}: {
  english: { title: string; description: string; format: Segment[] | null };
  lotId: string;
  title: string;
  description: string | null;
  /** bold / underline / colour of the description (segments of the same text) */
  descriptionFormat: Segment[] | null;
  canEdit: boolean;
  /** "ניהול עצמאי": the consignor manages the text, this person only reads it (the sentence to show) */
  lockNote: string | null;
  canApprove: boolean;
  approved: boolean;
  /** who approved and when */
  approvedNote: string | null;
  /** of the saved text and books: what an approval approves */
  hash: string;
  /** why the lot cannot be approved now */
  block: string | null;
  /** may start "יצירת תיאור משותף ב-AI" (and write its text into the lot) */
  canGenerate: boolean;
  initialNeedsUpdate: boolean;
  /** the current text was written by the AI and nobody has changed it since */
  fromAi: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const savedSegs = segmentsFor(description, descriptionFormat);
  const saved = { title, description: description ?? "", segs: JSON.stringify(mergeSegments(savedSegs)) };
  const [titleV, setTitleV] = useState(saved.title);
  const [desc, setDesc] = useState<Segment[]>(savedSegs);
  const [busy, setBusy] = useState<"save" | "approve" | "ai" | "dismiss" | "add" | null>(null);
  const [additions, setAdditions] = useState("");
  const [ai, setAi] = useState<AiState | null>(null);
  const [language, setLanguage] = useState<TextLanguage>("he");
  const [englishDirty, setEnglishDirty] = useState(false);

  // the page reads the server again by itself: what is typed stays, unless the saved text really changed (an AI text, somebody else's edit)
  const seen = useRef(JSON.stringify(saved));
  useEffect(() => {
    const next = JSON.stringify(saved);
    if (next === seen.current) return;
    seen.current = next;
    setTitleV(saved.title);
    setDesc(segmentsFor(description, descriptionFormat));
  });
  const dirty = titleV !== saved.title || plainText(desc) !== saved.description || JSON.stringify(mergeSegments(desc)) !== saved.segs;

  const loadAi = useCallback(async () => {
    setAi(await api<AiState>(`/api/lots/${lotId}/ai`));
  }, [lotId]);
  useEffect(() => {
    void loadAi().catch(() => undefined);
  }, [loadAi, title, description]);

  async function run(kind: "save" | "approve" | "dismiss", fn: () => Promise<unknown>, done: string) {
    setBusy(kind);
    try {
      await fn();
      toast.success(done);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  const save = () => {
    const segs = mergeSegments(desc);
    return run(
      "save",
      () => api(`/api/lots/${lotId}`, { method: "PATCH", json: { title: titleV.trim(), shortDescription: null, description: plainText(segs).trim() || null, textFormat: { description: hasFormatting(segs) ? segs : null } } }),
      "פרטי הלוט נשמרו",
    );
  };
  const approve = (yes: boolean) => run("approve", () => api(`/api/lots/${lotId}/approval`, { method: "POST", json: { approve: yes, hash } }), yes ? "פרטי הלוט אושרו" : "האישור בוטל");
  const dismiss = () => run("dismiss", () => api(`/api/lots/${lotId}/ai`, { method: "PATCH" }).then(loadAi), "התיאור אושר כמתאים להרכב הלוט");

  async function generate() {
    if (dirty && !window.confirm("יש שינויים שלא נשמרו בפרטי הלוט. יצירת תיאור ב-AI תחליף את הכותרת והתיאור. להמשיך?")) return;
    setBusy("ai");
    try {
      const r = await api<{ applied: boolean; applyError: string | null }>(`/api/lots/${lotId}/ai`, { method: "POST" });
      if (r.applied) toast.success("התיאור נכתב בפרטי הלוט", { detail: "בדקו, ערכו אם צריך, ואשרו. הנוסח הקודם נשמר בהיסטוריה." });
      else toast.error(r.applyError ?? "התיאור נוצר אך לא נכנס לפרטי הלוט");
      await loadAi().catch(() => undefined);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      await loadAi().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }

  /** "הוספת מידע ב-AI": a few minimal edits of the SAVED text (so unsaved typing must be saved first) */
  async function addInfo() {
    setBusy("add");
    try {
      const r = await api<{ changed: boolean; skipped: string[] }>(`/api/lots/${lotId}/ai/additions`, { method: "POST", json: { additions } });
      if (r.changed) {
        toast.success("המידע נוסף לפרטי הלוט", { detail: "בדקו ואשרו. הנוסח הקודם נשמר בהיסטוריה." });
        setAdditions("");
      } else toast.error("ה-AI לא מצא מה לשנות בטקסט", { detail: r.skipped.length ? r.skipped.join("; ") : undefined });
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const needsUpdate = ai ? ai.descriptionNeedsUpdate : initialNeedsUpdate;
  const lastRun = ai?.runs.find((r) => r.id === ai.appliedRunId) ?? null;
  const history = ai?.runs ?? [];

  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          פרטי הלוט
          <Badge tone={approved ? "green" : "warn"}>{approved ? "אושר" : dirty ? "יש שינויים שלא נשמרו" : fromAi ? "נוצר ב-AI, ממתין לבדיקה" : "ממתין לבדיקה ולאישור"}</Badge>
        </span>
      }
      actions={
        canGenerate && (
          <Button size="sm" variant="primary" icon={<Sparkles />} loading={busy === "ai"} disabled={!!busy || (!!ai && (!ai.available || ai.unapproved.length > 0))} onClick={generate}>
            יצירת תיאור משותף ב-AI
          </Button>
        )
      }
    >
      <div className="space-y-4 p-4" data-testid="lot-text" data-approved={approved ? "1" : "0"}>
        {lockNote && (
          <p className="rounded-md bg-stone-2 px-3 py-2 text-[12.5px] text-ink-2" role="note" data-testid="lot-text-lock">
            {lockNote}
          </p>
        )}

        {needsUpdate && (
          <div role="status" className="flex flex-wrap items-start gap-3 rounded-lg bg-warn-soft px-3.5 py-3 text-[13px] text-warn">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1 leading-relaxed">
              <b>התיאור דורש עדכון.</b> הוא נכתב להרכב קודם של הלוט (נוספו או הוסרו ספרים). אפשר ליצור תיאור חדש או לאשר שהתיאור הקיים עדיין מתאים.
              {ai?.appliedBasedOnOlderComposition && <span> הניתוח שנכנס ללוט מבוסס על הרכב קודם.</span>}
            </div>
            {canEdit && (
              <Button size="sm" loading={busy === "dismiss"} disabled={!!busy} onClick={dismiss}>
                התיאור עדיין מתאים
              </Button>
            )}
          </div>
        )}

        {canGenerate && ai && ai.unapproved.length > 0 && (
          <p role="status" className="rounded-lg bg-warn-soft px-3.5 py-2.5 text-[13px] leading-relaxed text-warn">
            יצירת תיאור משותף ב-AI אפשרית רק אחרי שפרטי כל הספרים בלוט נבדקו ואושרו. ממתינים לאישור:{" "}
            {ai.unapproved.map((u, i) => (
              <span key={u.itemId}>
                {i > 0 && ", "}
                <a href={`/inventory/${u.itemId}`} className="num font-mono underline">
                  {u.inventoryNumber}
                </a>
              </span>
            ))}
            .
          </p>
        )}

        {fromAi && lastRun && (
          <div className="space-y-2 rounded-lg border border-accent/30 bg-accent-soft/20 px-3.5 py-3 text-[12.5px]" data-testid="lot-ai-note">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
              <span className="inline-flex items-center gap-1 font-medium text-ink-2">
                <Sparkles className="size-3.5 text-accent" aria-hidden /> נוצר ב-AI
              </span>
              <span>
                {lastRun.model} · {fmt.relative(lastRun.createdAt)}
              </span>
            </div>
            {lastRun.unverifiedInfoUsed && <p className="rounded-md bg-warn-soft px-3 py-2 text-warn">בתיאור נעשה שימוש במידע שטרם אושר בידי אדם. הוא מנוסח בזהירות; כדאי לבדוק לפני האישור.</p>}
            {lastRun.mainFeature?.text && (
              <p>
                <b>המאפיין החשוב ביותר:</b> {lastRun.mainFeature.text} {lastRun.mainFeature.verified ? <span className="text-green">(מאומת)</span> : <span className="text-warn">(לא מאומת)</span>}
              </p>
            )}
            {lastRun.sharedSignificance?.status === "found" && lastRun.sharedSignificance.note && (
              <p>
                <b>חשיבות משותפת לקבוצה:</b> {lastRun.sharedSignificance.note}
              </p>
            )}
            {lastRun.warnings.length > 0 && (
              <div className="rounded-md bg-stone px-3 py-2">
                <b className="text-ink-2">לתשומת לב הבודק:</b>
                <ul className="mt-1 list-disc space-y-0.5 ps-5 text-muted">
                  {lastRun.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <LanguageSwitch value={language} onChange={setLanguage} />
        <div className={language === "en" ? undefined : "hidden"}>
          <EnglishText url={`/api/lots/${lotId}/english`} title={english.title} description={english.description} format={english.format} canEdit={canEdit} onDirtyChange={setEnglishDirty} />
        </div>
        <div className={language === "he" ? "space-y-4" : "hidden"}>
        <Field label="כותרת קטלוגית">{(p) => <Input {...p} value={titleV} readOnly={!canEdit} maxLength={300} onChange={(e) => setTitleV(e.target.value)} />}</Field>
        <Field label="תיאור קטלוגי">
          {(p) => <RichTextEditor {...p} aria-label="תיאור קטלוגי" rows={12} maxLength={20000} value={desc} onChange={setDesc} disabled={!canEdit} />}
        </Field>
        <p className="text-[12px] text-muted">אפשר לסמן מילים ולהדגיש אותן, להוסיף קו תחתון וצבע, כמו בפריט רגיל.</p>
        </div>
        {canGenerate && language === "he" && !!description?.trim() && (
          <div className="space-y-2.5 rounded-md border border-rule bg-stone-2/50 p-3" data-testid="lot-add-info">
            <Field label="הוספת מידע או תיקון" hint="מה שבדקתם ולא מופיע בתיאור, או מה שצריך לתקן: חתימה או הקדשה באחד הספרים, מקור הקבוצה, רקע, שנה או שם. אפשר לציין על איזה ספר מדובר. ה-AI יוסיף או יתקן רק את זה, בפסקה המתאימה, בלי לנסח מחדש את שאר הטקסט, וישמור את ההדגשות הקיימות. הנוסח הקודם נשמר בהיסטוריה.">
              {(p) => <Textarea {...p} rows={3} maxLength={4000} value={additions} onChange={(e) => setAdditions(e.target.value)} placeholder="למשל: בשער הספר השני חתימה של רבי משה סופר. כל הספרים מספריית בית המדרש בפרשבורג." />}
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="primary" icon={<Sparkles />} loading={busy === "add"} disabled={!!busy || dirty || !additions.trim() || (!!ai && !ai.available)} onClick={addInfo}>
                הוספת המידע ב-AI
              </Button>
              {dirty && <span className="text-[12px] text-warn">יש לשמור את השינויים בפרטי הלוט לפני הוספת מידע.</span>}
            </div>
          </div>
        )}
        {dirty && canEdit && (
          <div className="flex gap-2">
            <Button variant="primary" loading={busy === "save"} disabled={!!busy || !titleV.trim()} onClick={save}>
              שמירה
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setTitleV(saved.title);
                setDesc(segmentsFor(description, descriptionFormat));
              }}
            >
              ביטול
            </Button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 border-t border-rule pt-4 text-[13px]">
          {approved ? (
            <>
              <span className="text-muted">{approvedNote}</span>
              {canApprove && (
                <Button size="sm" variant="ghost" icon={<RotateCcw />} loading={busy === "approve"} onClick={() => approve(false)}>
                  ביטול האישור
                </Button>
              )}
            </>
          ) : canApprove ? (
            <>
              <Button variant="primary" icon={<Check />} loading={busy === "approve"} disabled={!!block || dirty || englishDirty || !!busy} onClick={() => approve(true)}>
                אישור פרטי הלוט
              </Button>
              {(dirty || englishDirty || block) && <span className="text-warn">{dirty || englishDirty ? "יש לשמור את השינויים לפני האישור" : block}</span>}
            </>
          ) : (
            <span className="text-muted">{block ?? "ממתין לאישור של מי שמוסמך לאשר."}</span>
          )}
        </div>

        {history.length > 0 && (
          <details className="rounded-lg border border-rule">
            <summary className="flex cursor-pointer items-center gap-2 px-3.5 py-2.5 text-[13px] font-medium text-ink-2">
              <History className="size-4" aria-hidden /> היסטוריית יצירות AI של הלוט ({history.length})
            </summary>
            <ul className="divide-y divide-rule border-t border-rule">
              {history.map((r) => (
                <li key={r.id} className="px-3.5 py-2.5 text-[12.5px]">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium">{fmt.dateTime(r.createdAt)}</span>
                    <span className="text-muted">{r.model}</span>
                    <span className="num text-muted">{r.members.length} ספרים</span>
                    {r.costUsd !== null && <span className="num text-muted">${r.costUsd.toFixed(3)}</span>}
                    {r.status === "FAILED" && <span className="text-danger">נכשל</span>}
                    {r.appliedAt && <span className="rounded bg-green-soft px-1.5 py-0.5 text-green">נכנס ללוט (גרסה {r.appliedVersion})</span>}
                    {r.discardedAt && <span className="text-muted">נדחה</span>}
                    {r.stale && r.status === "COMPLETED" && <span className="rounded bg-warn-soft px-1.5 py-0.5 text-warn">מבוסס על הרכב קודם</span>}
                  </div>
                  {r.error && <p className="mt-1 text-danger">{r.error}</p>}
                  {r.proposedTitle && <p className="mt-1 truncate text-muted">{r.proposedTitle}</p>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Panel>
  );
}
