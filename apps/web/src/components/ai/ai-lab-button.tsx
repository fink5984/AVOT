"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FlaskConical, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Tabs } from "@/components/ui/tabs";
import { api, errorMessage } from "@/lib/api";
import type { LabState } from "@/server/services/ai-lab";

const NAMES = { gemini: "ג'ימיני", openai: "OpenAI", claude: "קלוד" } as const;
type Tab = keyof typeof NAMES | "cheap" | "current";

/** the description as written, with the phrases the model marked shown in bold */
function Bolded({ text, phrases }: { text: string; phrases: string[] }) {
  const marks = phrases.filter((p) => p && text.includes(p));
  if (!marks.length) return <>{text}</>;
  const escaped = marks.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return <>{text.split(new RegExp(`(${escaped.join("|")})`, "g")).map((part, i) => (marks.includes(part) ? <strong key={i}>{part}</strong> : part))}</>;
}

/** "ניסוי מנועים": asks for the password, runs the three engines on this book and shows each answer in its own tab. */
export function AiLabButton({ itemId }: { itemId: string }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [state, setState] = useState<LabState | null>(null);
  const [tab, setTab] = useState<Tab>("cheap");
  const [improve, setImprove] = useState(true);
  const [addendum, setAddendum] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const call = useCallback(
    (action: "state" | "run" | "cheap" | "rewrite", extra: { addendum?: string | null; answers?: { index: number; text: string }[] } = {}) => api<LabState>(`/api/inventory/${itemId}/ai/lab`, { method: "POST", json: { action, password, ...extra } }),
    [itemId, password],
  );

  const enter = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await call("state");
      setState(s);
      setAddendum(s.addendum || s.defaultAddendum);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setState(await call("run", { addendum: improve ? addendum : null }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const start = async (action: "cheap" | "rewrite", answers?: { index: number; text: string }[]) => {
    setBusy(true);
    setError(null);
    try {
      setState(await call(action, { answers }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const running = !!state?.running || !!state?.cheap.running;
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

  const engine = state?.engines.find((e) => e.engine === tab);
  const hasResults = !!state?.engines.some((e) => e.description || e.error);

  return (
    <>
      <Button size="sm" icon={<FlaskConical />} onClick={() => setOpen(true)}>
        ניסוי מנועים
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="ניסוי 3 מנועי AI" description="אותן תמונות ואותן הנחיות לשלושתם. שום דבר בספר לא משתנה." width="xl">
        {!state ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void enter();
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
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" loading={busy || !!state.running} onClick={run}>
                {state.running ? "מנתח..." : hasResults ? "להריץ שוב" : "לנתח עם 3 המנועים"}
              </Button>
              <label className="flex items-center gap-1.5 text-[13px]">
                <input type="checkbox" checked={improve} onChange={(e) => setImprove(e.target.checked)} />
                עם תוספת השיפורים
              </label>
              {running && <span className="text-[13px] text-muted">זה לוקח כמה דקות. אפשר לסגור את החלון ולחזור.</span>}
            </div>
            {improve && (
              <details className="text-[13px]">
                <summary className="cursor-pointer text-muted">מה נוסף להנחיות (אפשר לערוך לפני ההרצה)</summary>
                <textarea value={addendum} onChange={(e) => setAddendum(e.target.value)} rows={12} className="mt-2 w-full rounded-md border border-rule-strong bg-paper p-3 leading-relaxed" />
                <button type="button" className="mt-1 text-muted underline" onClick={() => setAddendum(state.defaultAddendum)}>
                  חזרה לנוסח המקורי
                </button>
              </details>
            )}
            <Tabs<Tab>
              value={tab}
              onChange={setTab}
              label="תוצאות לפי מנוע"
              items={[
                { value: "cheap" as Tab, label: "המסלול החסכוני", adornment: state.cheap.running ? <Loader2 className="size-3.5 animate-spin" /> : undefined },
                ...state.engines.map((e) => ({ value: e.engine as Tab, label: NAMES[e.engine], adornment: e.pending ? <Loader2 className="size-3.5 animate-spin" /> : undefined })),
                { value: "current", label: "מה שבספר היום" },
              ]}
            />
            {tab === "cheap" ? (
              <Cheap cheap={state.cheap} busy={busy} onRun={() => void start("cheap")} onRewrite={(answers) => void start("rewrite", answers)} />
            ) : tab === "current" ? (
              <Answer headline={state.current.headline} description={state.current.description} empty="לספר עדיין אין כותרת ותיאור." />
            ) : engine ? (
              <div className="space-y-3">
                <p className="text-[12px] text-muted">
                  <span dir="ltr" className="font-mono">{engine.model}</span>
                  {engine.seconds !== null && ` · ${engine.seconds} שניות`}
                  {engine.costUsd !== null && ` · $${engine.costUsd.toFixed(2)}`}
                  {engine.images !== null && ` · ${engine.images} תמונות`}
                </p>
                {!engine.hasKey ? (
                  <p className="text-[13px] text-warn">
                    חסר מפתח בשרת: <span dir="ltr" className="font-mono">{engine.keyName}</span>
                  </p>
                ) : engine.pending ? (
                  <p className="text-[13px] text-muted">עדיין עובד...</p>
                ) : engine.error ? (
                  <p className="text-[13px] text-danger">{engine.error}</p>
                ) : (
                  <>
                    <Answer headline={engine.headline} description={engine.description} phrases={engine.boldPhrases} empty="עדיין לא הורץ." />
                    {engine.research && <Research research={engine.research} />}
                  </>
                )}
              </div>
            ) : null}
          </div>
        )}
        {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
      </Dialog>
    </>
  );
}

/** the economical route: its text, what it cost, and the places a person should read for it */
function Cheap({ cheap, busy, onRun, onRewrite }: { cheap: LabState["cheap"]; busy: boolean; onRun: () => void; onRewrite: (answers: { index: number; text: string }[]) => void }) {
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const given = Object.entries(answers)
    .map(([index, text]) => ({ index: Number(index), text: text.trim() }))
    .filter((a) => a.text);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" loading={busy || cheap.running} disabled={!!cheap.missingKeys.length} onClick={onRun}>
          {cheap.running ? "עובד..." : cheap.description ? "לנתח מחדש" : "לנתח במסלול החסכוני"}
        </Button>
        {cheap.costUsd !== null && (
          <span className="text-[12px] text-muted">
            ${cheap.costUsd.toFixed(2)}
            {cheap.seconds !== null && ` · ${cheap.seconds} שניות`}
          </span>
        )}
      </div>
      {!!cheap.missingKeys.length && (
        <p className="text-[13px] text-warn">
          חסר מפתח בשרת: <span dir="ltr" className="font-mono">{cheap.missingKeys.join(", ")}</span>
        </p>
      )}
      {cheap.error && <p className="text-[13px] text-danger">{cheap.error}</p>}
      {!cheap.error && <Answer headline={cheap.headline} description={cheap.description} phrases={cheap.boldPhrases} empty={cheap.running ? "זה לוקח כמה דקות." : "עדיין לא הורץ."} />}
      {!!cheap.parts.length && (
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted">פירוט המחיר</summary>
          <ul className="mt-1">
            {cheap.parts.map((p, i) => (
              <li key={i}>
                {p.step}: ${p.usd.toFixed(3)}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!!cheap.questions.length && (
        <form
          className="space-y-3 border-t border-rule-strong pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            onRewrite(given);
          }}
        >
          <h4 className="text-[14px] font-semibold">לבדיקה שלך: מה שהמנועים לא קראו בוודאות</h4>
          {cheap.questions.map((q, i) => {
            const done = cheap.confirmed.find((c) => c.point === q.point);
            return (
              <div key={q.point} className="space-y-1 text-[13px]">
                <label className="block">
                  {q.point}
                  {q.guess && <span className="text-muted"> (קריאת המנוע: {q.guess})</span>}
                  <input value={answers[i] ?? done?.text ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [i]: e.target.value }))} placeholder="מה כתוב? (אפשר להשאיר ריק)" className="mt-1 h-9 w-full rounded-md border border-rule-strong bg-paper px-3" />
                </label>
                {/* eslint-disable-next-line @next/next/no-img-element -- a generated cut-out, not a stored file */}
                {q.image && <img src={`data:image/jpeg;base64,${q.image}`} alt="הקטע מהצילום" className="max-h-80 rounded-md border border-rule-strong" />}
              </div>
            );
          })}
          <Button type="submit" variant="primary" loading={busy || cheap.running} disabled={!given.length}>
            לכתוב מחדש לפי מה שהקלדתי
          </Button>
        </form>
      )}
    </div>
  );
}

const VERDICTS: Record<string, string> = { confirmed: "אומת", corrected: "תוקן", added: "נוסף", unverified: "לא אומת" };

/** what the engine checked on the web: its findings, the pages the search returned and the text from before */
function Research({ research }: { research: NonNullable<LabState["engines"][number]["research"]> }) {
  return (
    <div className="space-y-2 border-t border-rule-strong pt-3 text-[13px]">
      {research.error ? (
        <p className="text-danger">החקר ברשת נכשל, מוצג הנוסח שלפניו: {research.error}</p>
      ) : (
        <p className="text-muted">
          חקר ברשת: {research.searches} חיפושים, {research.seconds} שניות
        </p>
      )}
      {!!research.findings.length && (
        <details>
          <summary className="cursor-pointer text-muted">מה נבדק ({research.findings.length})</summary>
          <ul className="mt-1 space-y-1">
            {research.findings.map((f, i) => (
              <li key={i}>
                <strong>{VERDICTS[f.verdict] ?? f.verdict}:</strong> {f.claim}
                {f.source && <span className="text-muted"> ({f.source})</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!!research.sources.length && (
        <details>
          <summary className="cursor-pointer text-muted">מקורות ({research.sources.length})</summary>
          <ul className="mt-1 space-y-1">
            {research.sources
              .filter((s) => /^https?:\/\//i.test(s.url))
              .map((s) => (
                <li key={s.url}>
                  <a href={s.url} target="_blank" rel="noopener noreferrer" className="underline" dir="auto">
                    {s.title || s.url}
                  </a>
                </li>
              ))}
          </ul>
        </details>
      )}
      <details>
        <summary className="cursor-pointer text-muted">הנוסח שלפני החקר</summary>
        <div className="mt-2">
          <Answer headline={research.before.headline} description={research.before.description} empty="" />
        </div>
      </details>
    </div>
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
