"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FlaskConical } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { api, errorMessage } from "@/lib/api";
import type { LabState } from "@/server/services/ai-lab";

interface Finish {
  answers: { index: number; text: string; unreadable?: boolean }[];
  focus?: string;
  note?: string;
}

/** the description as written, with the phrases the model marked shown in bold */
function Bolded({ text, phrases }: { text: string; phrases: string[] }) {
  const marks = phrases.filter((p) => p && text.includes(p));
  if (!marks.length) return <>{text}</>;
  const escaped = marks.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return <>{text.split(new RegExp(`(${escaped.join("|")})`, "g")).map((part, i) => (marks.includes(part) ? <strong key={i}>{part}</strong> : part))}</>;
}

/** "ניתוח AI - ניסוי": password, analysis, the questions for the editor, and the result beside what the book has today. */
export function AiLabButton({ itemId }: { itemId: string }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [state, setState] = useState<LabState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const call = useCallback((action: "state" | "cheap" | "finish", extra: Partial<Finish> = {}) => api<LabState>(`/api/inventory/${itemId}/ai/lab`, { method: "POST", json: { action, password, ...extra } }), [itemId, password]);

  const send = async (action: "state" | "cheap" | "finish", extra?: Finish) => {
    setBusy(true);
    setError(null);
    try {
      setState(await call(action, extra));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const running = !!state?.cheap.running;
  // The dialog opens itself after it renders, so the field is focused from here.
  const passwordRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) passwordRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open || !running) return;
    const timer = setInterval(() => {
      call("state").then(setState, (e) => setError(errorMessage(e)));
    }, 5000);
    return () => clearInterval(timer);
  }, [open, running, call]);

  return (
    <>
      <Button size="sm" icon={<FlaskConical />} onClick={() => setOpen(true)}>
        ניתוח AI - ניסוי
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="ניתוח AI - ניסוי" description="שום דבר בספר לא משתנה." width="xl">
        {!state ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void send("state");
            }}
          >
            <label className="grid gap-1 text-[13px]">
              סיסמה
              <input type="password" inputMode="numeric" autoComplete="off" ref={passwordRef} value={password} onChange={(e) => setPassword(e.target.value)} className="h-9 rounded-md border border-rule-strong bg-paper px-3" />
            </label>
            <Button type="submit" variant="primary" loading={busy} disabled={!password}>
              כניסה
            </Button>
          </form>
        ) : (
          <Experiment itemId={itemId} state={state} busy={busy} onRun={() => void send("cheap")} onFinish={(extra) => void send("finish", extra)} />
        )}
        {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
      </Dialog>
    </>
  );
}

function Experiment({ itemId, state: { cheap, current }, busy, onRun, onFinish }: { itemId: string; state: LabState; busy: boolean; onRun: () => void; onFinish: (extra: Finish) => void }) {
  const keep = `ai-lab:${itemId}:${cheap.questions.map((q) => q.point).join("|")}`;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        {!cheap.waiting && (
          <Button variant="primary" loading={busy || cheap.running} disabled={!!cheap.missingKeys.length} onClick={onRun}>
            {cheap.running ? "עובד..." : cheap.description ? "לנתח מחדש" : "לנתח את הספר"}
          </Button>
        )}
        {cheap.costUsd !== null && <span className="text-[12px] text-muted">עלות עד כה: ${cheap.costUsd.toFixed(2)}</span>}
      </div>
      {cheap.running && <p className="text-[13px] text-muted">זה לוקח כמה דקות. אפשר לסגור את החלון ולחזור.</p>}
      {!!cheap.missingKeys.length && (
        <p className="text-[13px] text-warn">
          חסר מפתח בשרת: <span dir="ltr" className="font-mono">{cheap.missingKeys.join(", ")}</span>
        </p>
      )}
      {cheap.error && <p className="text-[13px] text-danger">{cheap.error}</p>}
      {cheap.waiting && !cheap.running && <Questions key={keep} keep={keep} cheap={cheap} busy={busy} onFinish={onFinish} />}
      {!!cheap.description && !cheap.running && (
        <div className="grid gap-4 md:grid-cols-2">
          <section>
            <h4 className="mb-2 text-[13px] font-semibold text-muted">הנוסח החדש (ניסוי)</h4>
            <Answer headline={cheap.headline} description={cheap.description} phrases={cheap.boldPhrases} empty="" />
          </section>
          <section>
            <h4 className="mb-2 text-[13px] font-semibold text-muted">מה שבספר היום</h4>
            <Answer headline={current.headline} description={current.description} empty="לספר עדיין אין כותרת ותיאור." />
          </section>
        </div>
      )}
    </div>
  );
}

const OTHER = "__other";
const UNREADABLE = "__unreadable";
const field = "h-9 w-full rounded-md border border-rule-strong bg-paper px-3";

/** one question: the engine's suggestions, a field for the editor's own words, or "cannot be read" */
function Choice({ name, options, choice, typed, unreadable, onChoice, onTyped }: { name: string; options: string[]; choice: string; typed: string; unreadable: string; onChoice: (v: string) => void; onTyped: (v: string) => void }) {
  const radio = (value: string, label: string) => (
    <label key={value} className="flex items-center gap-2">
      <input type="radio" name={name} checked={choice === value} onChange={() => onChoice(value)} />
      {label}
    </label>
  );
  return (
    <div className="space-y-1">
      {options.map((o) => radio(o, o))}
      <div className="flex items-center gap-2">
        <input type="radio" name={name} aria-label="תשובה אחרת" checked={choice === OTHER} onChange={() => onChoice(OTHER)} />
        {/* writing in the field, or entering it, is choosing it */}
        <input value={typed} onFocus={() => onChoice(OTHER)} onChange={(e) => onTyped(e.target.value)} maxLength={300} aria-label="תשובה אחרת" placeholder="תשובה אחרת - לכתוב כאן" className={field} />
      </div>
      {radio(UNREADABLE, unreadable)}
    </div>
  );
}

/** what was filled in, kept in this browser until the questions change: closing the window loses nothing */
function useKept<T>(key: string, empty: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? empty;
    } catch {
      return empty;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // a full or blocked storage only means nothing is remembered
    }
  }, [key, value]);
  return [value, setValue] as const;
}

function Questions({ keep, cheap, busy, onFinish }: { keep: string; cheap: LabState["cheap"]; busy: boolean; onFinish: (extra: Finish) => void }) {
  const [choice, setChoice] = useKept<Record<string, string>>(`${keep}:choice`, {});
  const [typed, setTyped] = useKept<Record<string, string>>(`${keep}:typed`, {});
  const [zoom, setZoom] = useState<string | null>(null);
  const [note, setNote] = useKept(`${keep}:note`, "");

  const value = (key: string) => (choice[key] === OTHER ? (typed[key] ?? "").trim() : choice[key] === UNREADABLE ? "" : (choice[key] ?? ""));
  const keys = [...cheap.questions.map((_, i) => String(i)), "focus"];
  const answered = keys.filter((k) => choice[k] === UNREADABLE || value(k)).length;
  const finish = (skip: boolean) =>
    onFinish({
      answers: skip ? [] : cheap.questions.map((_, i) => ({ index: i, text: value(String(i)), unreadable: choice[String(i)] === UNREADABLE })),
      focus: skip ? undefined : value("focus") || undefined,
      note: skip ? undefined : note.trim() || undefined,
    });
  const set = (key: string) => ({ choice: choice[key] ?? "", typed: typed[key] ?? "", onChoice: (v: string) => setChoice((c) => ({ ...c, [key]: v })), onTyped: (v: string) => setTyped((t) => ({ ...t, [key]: v })) });

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        finish(false);
      }}
    >
      <h4 className="text-[15px] font-semibold">לפני שנכתוב: {keys.length === 1 ? "שאלה אחת" : `${keys.length} שאלות`}</h4>
      {cheap.questions.map((q, i) => (
        <fieldset key={q.point} className="space-y-2 text-[13px]">
          <legend className="font-medium">
            {i + 1}. {q.point}
          </legend>
          {q.image && (
            <button type="button" onClick={() => setZoom(q.image)} title="להגדלה">
              {/* eslint-disable-next-line @next/next/no-img-element -- a generated cut-out, not a stored file */}
              <img src={`data:image/jpeg;base64,${q.image}`} alt="הקטע מהצילום" className="max-h-64 max-w-full cursor-zoom-in rounded-md border border-rule-strong" />
            </button>
          )}
          <Choice name={`q${i}`} options={q.options} unreadable="לא קריא / לא יודע" {...set(String(i))} />
        </fieldset>
      ))}
      <fieldset className="space-y-2 text-[13px]">
        <legend className="font-medium">במה להתמקד? מה הכי מעניין בספר הזה?</legend>
        <Choice name="focus" options={cheap.angles} unreadable="שהמערכת תחליט" {...set("focus")} />
      </fieldset>
      <label className="block text-[13px]">
        <span className="font-medium">עוד משהו שידוע לך על הספר? (לא חובה)</span>
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={800} className="mt-1 w-full rounded-md border border-rule-strong bg-paper p-3" />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" loading={busy} disabled={answered < keys.length}>
          לכתוב את הכתבה
        </Button>
        <Button type="button" loading={busy} onClick={() => finish(true)}>
          לדלג ולכתוב בלי לענות
        </Button>
        {answered < keys.length && <span className="text-[12px] text-muted">נענו {answered} מתוך {keys.length}</span>}
      </div>
      <Dialog open={!!zoom} onClose={() => setZoom(null)} title="הקטע מהצילום" width="xl">
        {zoom && (
          <div className="overflow-auto">
            {/* eslint-disable-next-line @next/next/no-img-element -- a generated cut-out, not a stored file */}
            <img src={`data:image/jpeg;base64,${zoom}`} alt="הקטע מהצילום בגדול" className="w-[200%] max-w-none" />
          </div>
        )}
      </Dialog>
    </form>
  );
}

function Answer({ headline, description, phrases = [], empty }: { headline: string | null; description: string | null; phrases?: string[]; empty: string }) {
  if (!headline && !description) return <p className="text-[13px] text-muted">{empty}</p>;
  return (
    <article className="space-y-3">
      <h3 className="text-[16px] font-semibold">{headline}</h3>
      <p className="whitespace-pre-wrap text-[14px] leading-7">
        <Bolded text={description ?? ""} phrases={phrases} />
      </p>
      <Button size="sm" onClick={() => void navigator.clipboard.writeText(`${headline ?? ""}\n\n${description ?? ""}`)}>
        העתקה
      </Button>
    </article>
  );
}
