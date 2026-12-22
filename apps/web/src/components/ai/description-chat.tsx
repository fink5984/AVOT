"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, RotateCcw, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { wordDiff } from "@/lib/word-diff";
import type { getChat } from "@/server/services/description-chat";

/*
 * The description chat on the book page: write what to add or change, see the whole text rewritten with the changes
 * marked, keep refining, and approve. The book changes only on approval.
 */

type Chat = Awaited<ReturnType<typeof getChat>>;

const LABEL: Record<string, string> = {
  catalogHeadline: "כותרת קטלוגית",
  catalogDescription: "תיאור קטלוגי",
  subtitle: "כותרת משנה",
  author: "מחבר / יוצר",
  printPlace: "מקום דפוס",
  printYear: "שנת דפוס",
  publisher: "מדפיס / הוצאה",
  edition: "מהדורה",
  bibliographicNotes: "פרטים ביבליוגרפיים",
  conditionNotes: "מצב העותק",
};

function Changes({ before, after }: { before: string; after: string }) {
  const parts = useMemo(() => wordDiff(before, after), [before, after]);
  return (
    <p className="whitespace-pre-wrap leading-relaxed">
      {parts.map((p, i) =>
        p.kind === "same" ? <span key={i}>{p.text}</span> : p.kind === "added" ? <ins key={i} className="rounded-sm bg-green-2/15 no-underline">{p.text}</ins> : <del key={i} className="rounded-sm bg-danger-soft text-danger">{p.text}</del>,
      )}
    </p>
  );
}

export function DescriptionChat({ itemId, detailsVersion, disabled, beforeSend, onApproved }: {
  itemId: string;
  /** the page's saved version: a change reloads the conversation, so the draft is compared with the current text */
  detailsVersion: number;
  /** another AI action is running on the book */
  disabled: boolean;
  /** saves what is typed in the fields; false = there are unsaved edits and nothing should be sent */
  beforeSend: () => Promise<boolean>;
  onApproved: () => Promise<void>;
}) {
  const toast = useToast();
  const [chat, setChat] = useState<Chat | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"send" | "approve" | "discard" | null>(null);
  const [showChanges, setShowChanges] = useState(true);
  const [sending, setSending] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const url = `/api/inventory/${itemId}/ai/chat`;

  const load = useCallback(async () => {
    try {
      setChat(await api<Chat>(url));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [url, toast]);
  useEffect(() => void load(), [load, detailsVersion]);

  // a turn somebody else started (or one left running when the page was closed) is followed until it ends
  const running = chat?.turns.some((t) => t.running) ?? false;
  useEffect(() => {
    if (!running || busy) return;
    const timer = setTimeout(() => void load(), 3000);
    return () => clearTimeout(timer);
  }, [running, busy, chat, load]);

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [chat?.turns.length, sending]);

  async function send() {
    const text = message.trim();
    if (!text || busy) return;
    setBusy("send");
    try {
      if (!(await beforeSend())) return;
      setSending(text);
      setMessage("");
      const next = await api<Chat>(url, { method: "POST", json: { message: text, requestKey: crypto.randomUUID() } });
      setChat(next);
      // a failed turn gives the text back, ready to send again
      if (next.turns.at(-1)?.error) setMessage(text);
    } catch (err) {
      setMessage(text);
      toast.error(errorMessage(err));
    } finally {
      setSending(null);
      setBusy(null);
    }
  }

  async function approve() {
    if (!chat?.draft) return;
    setBusy("approve");
    try {
      if (!(await beforeSend())) return;
      setChat(await api<Chat>(`${url}/approve`, { method: "POST", json: { turnId: chat.draft.turnId } }));
      await onApproved();
      toast.success("הנוסח אושר ונשמר בספר");
    } catch (err) {
      toast.error(errorMessage(err));
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function discard() {
    if (!window.confirm("למחוק את הטיוטה ולהתחיל שיחה חדשה? הספר עצמו לא ישתנה.")) return;
    setBusy("discard");
    try {
      setChat(await api<Chat>(url, { method: "DELETE" }));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const draft = chat?.draft;
  const rows = draft
    ? Object.entries({ catalogHeadline: draft.catalogHeadline, ...draft.fields, catalogDescription: draft.catalogDescription })
        .map(([field, after]) => ({ field, after: after ?? "", before: (chat!.saved as Record<string, string | null>)[field] ?? "" }))
        .filter((r) => r.after && r.after !== r.before)
    : [];
  const blocked = disabled || running;

  return (
    <section className="space-y-3 rounded-md border border-rule bg-stone-2/50 p-3" data-testid="description-chat">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-ink">שיחה על התיאור</h3>
        <div className="flex items-center gap-3 text-[12px] text-muted">
          {!!chat?.costUsd && <span className="num">עלות השיחות בספר: ${chat.costUsd.toFixed(2)}</span>}
          {!!chat?.turns.length && (
            <button type="button" className="inline-flex min-h-8 items-center gap-1 font-medium text-info underline disabled:opacity-50" disabled={!!busy || running} onClick={() => void discard()}>
              <RotateCcw className="size-3" aria-hidden />
              התחלה מחדש
            </button>
          )}
        </div>
      </div>

      {(!!chat?.turns.length || sending) && (
        <div ref={list} className="max-h-72 space-y-2 overflow-y-auto text-[13px]" aria-live="polite">
          {chat?.turns.map((t) => (
            <div key={t.id} className="space-y-1.5">
              <div className="ms-6 rounded-md bg-info-soft px-3 py-2">
                {t.by && <div className="text-[11px] text-muted">{t.by}</div>}
                <div className="max-h-32 overflow-y-auto whitespace-pre-wrap">{t.message}</div>
              </div>
              {t.reply && <div className="me-6 whitespace-pre-wrap rounded-md border border-rule bg-paper px-3 py-2">{t.reply}</div>}
              {t.running && <div className="me-6 px-1 text-ink-2">כותב…</div>}
              {t.error && <div className="me-6 rounded-md bg-danger-soft px-3 py-2 text-danger" role="alert">{t.error}</div>}
            </div>
          ))}
          {sending && (
            <div className="space-y-1.5">
              <div className="ms-6 max-h-32 overflow-y-auto whitespace-pre-wrap rounded-md bg-info-soft px-3 py-2">{sending}</div>
              <div className="me-6 px-1 text-ink-2">כותב…</div>
            </div>
          )}
        </div>
      )}

      {chat?.draftStale && <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">פרטי הספר נערכו אחרי הטיוטה האחרונה. שלחו הודעה נוספת, והנוסח ייכתב מחדש על הפרטים המעודכנים.</p>}

      {draft && rows.length > 0 && (
        <div className="space-y-3 rounded-md border border-warn/40 bg-paper p-3" data-testid="chat-draft">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-ink">טיוטה, עדיין לא נשמרה בספר</span>
            <label className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-[12px] text-ink-2">
              <input type="checkbox" checked={showChanges} onChange={(e) => setShowChanges(e.target.checked)} />
              סימון השינויים
            </label>
          </div>
          {rows.map((r) => (
            <div key={r.field} className="text-[13.5px]">
              <div className="text-[11.5px] font-medium text-muted">{LABEL[r.field] ?? r.field}</div>
              <div className={cn(r.field === "catalogHeadline" && "font-semibold")}>{showChanges ? <Changes before={r.before} after={r.after} /> : <p className="whitespace-pre-wrap leading-relaxed">{r.after}</p>}</div>
            </div>
          ))}
          <Button variant="primary" size="sm" icon={<Check />} loading={busy === "approve"} disabled={!!busy || blocked} onClick={() => void approve()} data-testid="chat-approve">
            אשר ושמור בספר
          </Button>
        </div>
      )}

      <Textarea
        aria-label="הודעה על התיאור"
        rows={3}
        maxLength={20_000}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          // Ctrl+Enter sends; Enter alone is a new line, texts are often pasted and edited here
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void send();
        }}
        placeholder={chat?.turns.length ? "מה לשנות? למשל: תקצר את הפסקה השנייה" : "מה להוסיף או לתקן? למשל: בעל העותק הוא... אפשר גם להדביק טקסט ארוך"}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="primary" icon={<Send />} loading={busy === "send"} disabled={!!busy || blocked || !message.trim()} onClick={() => void send()}>
          שליחה
        </Button>
        <span className="text-[12px] text-muted">{disabled ? "פעולת AI פעילה על הספר, אפשר לשלוח בסיומה." : "שום דבר לא משתנה בספר עד לאישור."}</span>
      </div>
    </section>
  );
}
