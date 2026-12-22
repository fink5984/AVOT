"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Check, Globe, Sparkles } from "lucide-react";
import { fmt } from "@/i18n";
import { Button } from "@/components/ui/button";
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

export function DescriptionChat({ itemId, detailsVersion, disabled, beforeSend, onApproved, notices }: {
  itemId: string;
  /** the page's saved version: a change reloads the conversation, so the draft is compared with the current text */
  detailsVersion: number;
  /** another AI action is running on the book */
  disabled: boolean;
  /** saves what is typed in the fields; false = there are unsaved edits and nothing should be sent */
  beforeSend: () => Promise<boolean>;
  onApproved: () => Promise<void>;
  /** what the page has to say about earlier changes (undo, a held-back result): shown inside the window */
  notices?: React.ReactNode;
}) {
  const toast = useToast();
  const [chat, setChat] = useState<Chat | null>(null);
  const [message, setMessage] = useState("");
  /** "חיפוש ברשת" pressed for the next message */
  const [search, setSearch] = useState(false);
  const [busy, setBusy] = useState<"send" | "approve" | "discard" | null>(null);
  /** null = by the size of the change: marks help with an addition, and get in the way of a full rewrite */
  const [markChoice, setMarkChoice] = useState<boolean | null>(null);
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

  // a new message or answer: its beginning is brought into view (a draft is long, its end would hide the answer)
  const last = chat?.turns.at(-1);
  useEffect(() => {
    const box = list.current;
    const turn = box?.querySelector<HTMLElement>("[data-turn]:last-of-type");
    if (box && turn) box.scrollTo({ top: turn.offsetTop - 12 });
  }, [last?.id, last?.reply, sending]);

  // the message box grows with what is typed, up to a limit
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [message]);

  async function send() {
    const text = message.trim();
    if (!text || busy) return;
    setBusy("send");
    try {
      if (!(await beforeSend())) return;
      setSending(text);
      setMessage("");
      const next = await api<Chat>(url, { method: "POST", json: { message: text, research: search, requestKey: crypto.randomUUID() } });
      setChat(next);
      // a failed turn gives the text back, ready to send again
      if (next.turns.at(-1)?.error) setMessage(text);
      else setSearch(false);
    } catch (err) {
      setMessage(text);
      toast.error(errorMessage(err));
      // the server may still be working on it (a search takes a while): the conversation says
      await load();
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
    if (!window.confirm("לבטל את הטיוטה? הספר לא ישתנה, וההתכתבות נשארת.")) return;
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
    ? Object.entries({ catalogHeadline: draft.catalogHeadline, catalogDescription: draft.catalogDescription, ...draft.fields })
        .map(([field, after]) => ({ field, after: after ?? "", before: (chat!.saved as Record<string, string | null>)[field] ?? "" }))
        .filter((r) => r.after && r.after !== r.before)
    : [];
  const blocked = disabled || running;
  const description = rows.find((r) => r.field === "catalogDescription");
  const heavy = useMemo(() => {
    if (!description?.before) return false;
    const removed = wordDiff(description.before, description.after).reduce((n, p) => n + (p.kind === "removed" ? p.text.length : 0), 0);
    return removed > description.before.length * 0.3;
  }, [description?.before, description?.after]);
  const showChanges = markChoice ?? !heavy;

  const empty = !chat?.turns.length && !sending;
  const draftCard = draft && rows.length > 0 && (
    <div className="overflow-hidden rounded-2xl border border-rule bg-stone-2/40" data-testid="chat-draft">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-4 py-1.5">
        <span className="text-[12px] font-semibold text-ink-2">הנוסח המוצע</span>
        <label className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-[12px] text-muted">
          <input type="checkbox" className="accent-[var(--color-ink)]" checked={showChanges} onChange={(e) => setMarkChoice(e.target.checked)} />
          סימון השינויים
        </label>
      </div>
      <div className="space-y-3 px-4 py-3">
        {rows.map((r) => (
          <div key={r.field}>
            {r.field !== "catalogHeadline" && r.field !== "catalogDescription" && <div className="text-[11.5px] font-medium text-muted">{LABEL[r.field] ?? r.field}</div>}
            <div className={cn(r.field === "catalogHeadline" && "text-[15.5px] font-semibold text-ink")}>{showChanges ? <Changes before={r.before} after={r.after} /> : <p className="whitespace-pre-wrap leading-relaxed">{r.after}</p>}</div>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <section className="flex flex-col overflow-hidden rounded-3xl border border-rule bg-paper shadow-sm" data-testid="description-chat">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-4 py-2.5">
        <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
          <span className="grid size-7 place-items-center rounded-full bg-ink text-paper">
            <Sparkles className="size-3.5" aria-hidden />
          </span>
          שיחה על התיאור
        </h3>
        <div className="flex items-center gap-3 text-[12px] text-muted">
          {!!chat?.costUsd && <span className="num">${chat.costUsd.toFixed(2)}</span>}
        </div>
      </header>

      {empty ? (
        <div className="px-4 pb-2 pt-8 text-center">
          <p className="text-[18px] font-semibold text-ink">מה להוסיף או לתקן?</p>
          <p className="mt-1 text-[13px] text-muted">כתבו בשפה חופשית או הדביקו טקסט, והתיאור ייכתב מחדש עם המידע.</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {["בעל החתימה בספר הוא ", "תקצר את התיאור", "תנסח כותרת חזקה יותר", "להוסיף למצב העותק: "].map((x) => (
              <button
                key={x}
                type="button"
                className="min-h-9 rounded-full border border-rule px-3.5 text-[12.5px] text-ink-2 hover:bg-stone-2"
                onClick={() => {
                  setMessage(x);
                  input.current?.focus();
                }}
              >
                {x.replace(/[: ]+$/, "")}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div ref={list} className="relative max-h-[60vh] min-h-48 space-y-5 overflow-y-auto px-4 py-4 text-[13.5px]" aria-live="polite">
          {chat?.turns.map((t, i) => (
            <div key={t.id} data-turn className="space-y-3">
              <div className="ms-auto w-fit max-w-[85%] px-2 text-end text-[11.5px] text-muted" data-testid="chat-author">
                {t.by ?? "משתמש"} · {fmt.dateTime(new Date(t.at))}
              </div>
              <div className="!mt-1 ms-auto w-fit max-w-[85%] rounded-3xl bg-stone-2 px-4 py-2.5">
                <div className="max-h-40 overflow-y-auto whitespace-pre-wrap">{t.message}</div>
              </div>
              {t.reply && <div className="whitespace-pre-wrap leading-relaxed">{t.reply}</div>}
              {t.sources.length > 0 && (
                <details className="text-[12px] text-ink-2" data-testid="chat-sources">
                  <summary className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border border-rule px-3">
                    <Globe className="size-3.5" aria-hidden />
                    {t.sources.length} מקורות מהרשת
                  </summary>
                  <p className="mt-1.5 text-muted">נבדק: {t.searched.join(" · ")}. המקורות לא אומתו, בדקו לפני אישור.</p>
                  <ul className="mt-1 space-y-0.5">
                    {t.sources.map((x) => (
                      <li key={x.url}>
                        <a href={x.url} target="_blank" rel="noopener noreferrer nofollow" className="text-info underline">
                          <bdi>{x.title}</bdi>
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {t.running && <div className="animate-pulse text-muted">כותב…</div>}
              {t.error && <div className="rounded-2xl bg-danger-soft px-4 py-2.5 text-danger" role="alert">{t.error}</div>}
              {i === chat.turns.length - 1 && !sending && draftCard}
              {t.closed && (
                <div className="flex items-center gap-3 text-[11.5px] text-muted">
                  <span className="h-px flex-1 bg-rule" />
                  <span>
                    {t.closed.how === "approved" ? "אושר ונשמר בספר" : "הטיוטה בוטלה"}
                    {t.closed.by ? ` · ${t.closed.by}` : ""}
                    {t.closed.at ? ` · ${fmt.dateTime(new Date(t.closed.at))}` : ""}
                  </span>
                  <span className="h-px flex-1 bg-rule" />
                </div>
              )}
            </div>
          ))}
          {sending && (
            <div data-turn className="space-y-3">
              <div className="ms-auto max-h-40 w-fit max-w-[85%] overflow-y-auto whitespace-pre-wrap rounded-3xl bg-stone-2 px-4 py-2.5">{sending}</div>
              <div className="animate-pulse text-muted">{search ? "מחפש ברשת וכותב, זה יכול לקחת דקה או שתיים…" : "כותב…"}</div>
            </div>
          )}
        </div>
      )}

      <footer className="space-y-2 px-3 pb-3 pt-2">
        {chat?.draftStale && <p className="rounded-2xl bg-warn-soft px-4 py-2 text-[12.5px] text-warn">פרטי הספר נערכו אחרי הטיוטה האחרונה. שלחו הודעה נוספת, והנוסח ייכתב מחדש על הפרטים המעודכנים.</p>}
        {draftCard && !sending && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-warn-soft px-4 py-2">
            <span className="text-[12.5px] text-warn">הטיוטה עדיין לא נשמרה בספר</span>
            <button type="button" className="ms-auto min-h-8 rounded-full px-3 text-[12.5px] font-medium text-ink-2 hover:bg-paper disabled:opacity-50" disabled={!!busy || running} onClick={() => void discard()}>
              ביטול הטיוטה
            </button>
            <Button variant="primary" size="sm" className="rounded-full" icon={<Check />} loading={busy === "approve"} disabled={!!busy || blocked} onClick={() => void approve()} data-testid="chat-approve">
              אשר ושמור בספר
            </Button>
          </div>
        )}
        {notices}
        <div className="flex items-end gap-2 rounded-[1.75rem] border border-rule bg-paper py-1.5 pe-1.5 ps-1.5 shadow-sm focus-within:border-ink/40">
          <button
            type="button"
            aria-pressed={search}
            title={chat?.searchBlocked ?? "חיפוש ברשת להודעה הזו"}
            disabled={!!chat?.searchBlocked || !!busy}
            onClick={() => setSearch((x) => !x)}
            className={cn("inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-40", search ? "bg-info-soft text-info" : "text-ink-2 hover:bg-stone-2")}
          >
            <Globe className="size-4" aria-hidden />
            <span className={cn(!search && "max-sm:sr-only")}>חיפוש ברשת</span>
          </button>
          <textarea
            ref={input}
            aria-label="הודעה על התיאור"
            rows={1}
            maxLength={20_000}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter is a new line (pasting keeps its lines either way)
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!blocked) void send();
              }
            }}
            placeholder={chat?.turns.length ? "מה לשנות?" : "כתבו כאן…"}
            className="min-h-9 flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-6 outline-none placeholder:text-muted"
          />
          <button type="button" aria-label="שליחה" title="שליחה" className="grid size-9 shrink-0 place-items-center rounded-full bg-ink text-paper disabled:opacity-30" disabled={!!busy || blocked || !message.trim()} onClick={() => void send()}>
            <ArrowUp className="size-4.5" aria-hidden />
          </button>
        </div>
        <p className="text-center text-[11.5px] text-muted">{disabled ? "פעולת AI פעילה על הספר, אפשר לשלוח בסיומה." : "שום דבר לא משתנה בספר עד לאישור."}</p>
      </footer>
    </section>
  );
}
