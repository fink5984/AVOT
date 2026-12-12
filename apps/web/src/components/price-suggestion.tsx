"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ExternalLink, Search, RefreshCw } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatUsd } from "@/lib/money";
import { fmt } from "@/i18n";
import type { Finding, PriceSuggestionResult, Tier } from "@/server/pricing/core";

interface Data {
  price: string | null;
  priceVersion: number;
  pending: boolean;
  error: string | null;
  suggestion: { id: string; openingUsd: string; confidence: string | null; at: string; stale: boolean; chosen: boolean; result: PriceSuggestionResult } | null;
}

const CONFIDENCE: Record<string, string> = { high: "ביטחון גבוה", medium: "ביטחון בינוני", low: "ביטחון נמוך" };
const TIERS: Record<Tier, string> = { A: "אותה מהדורה", B: "אותו חיבור, מהדורה אחרת", C: "מאפיין דומה (ייחוס, חתימה)", D: "פריטים מאותו סוג" };

/**
 * The suggested starting price, under the price itself. It is never the price: ticking the box sets it (and the price
 * history says it was picked), unticking brings back the price from before. `compact` is the catalog table's row.
 */
export function PriceSuggestion({ lotId, canChoose, compact, summary, onChanged }: { lotId: string; canChoose: boolean; compact?: boolean; summary?: { openingUsd: string; confidence: string | null } | null; onChanged?: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [data, setData] = useState<Data | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await api<Data>(`/api/lots/${lotId}/price-suggestion`);
      setData(d);
      return d;
    } catch (err) {
      toast.error(errorMessage(err));
      return null;
    }
  }, [lotId, toast]);

  // the table has hundreds of rows: it asks for the details only when a person does
  useEffect(() => {
    if (!compact) void load();
  }, [compact, load]);
  useEffect(() => {
    if (!data?.pending) return;
    const t = setTimeout(() => void load(), 5000);
    return () => clearTimeout(t);
  }, [data, load]);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    try {
      setData(await api<Data>(`/api/lots/${lotId}/price-suggestion`, { method: "POST", json: body }));
      onChanged?.();
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      await load();
    }
    setBusy(false);
  }

  async function toggle(checked: boolean) {
    const d = data ?? (await load());
    if (!d?.suggestion) return;
    await act(checked ? { action: "choose", suggestionId: d.suggestion.id, expectedVersion: d.priceVersion } : { action: "unchoose", expectedVersion: d.priceVersion });
  }

  const s = data?.suggestion ?? null;
  const shown = s ?? summary ?? null;
  if (compact && !shown) return null;

  return (
    <div className={cn("text-[12.5px]", compact ? "flex flex-wrap items-center gap-1.5" : "mt-3 border-t border-rule pt-3")}>
      {shown ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className={cn("inline-flex items-center gap-1.5", canChoose && "cursor-pointer")}>
            {canChoose && <input type="checkbox" checked={!!s?.chosen} disabled={busy} onChange={(e) => void toggle(e.target.checked)} aria-label="לקבוע את ההצעה כמחיר הפתיחה" className="size-4 accent-[var(--color-ink)]" />}
            <span className="text-muted">הצעה:</span>
            <span className={cn("num font-semibold", !compact && "text-[15px]")}>{formatUsd(shown.openingUsd)}</span>
          </label>
          {!compact && shown.confidence && <span className={cn("rounded px-1.5 py-0.5 text-[11.5px]", shown.confidence === "low" ? "bg-accent-soft text-ink" : "bg-stone text-muted")}>{CONFIDENCE[shown.confidence]}</span>}
          <button
            type="button"
            onClick={async () => {
              if (!data) await load();
              setOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-muted hover:bg-stone hover:text-ink"
            title="כל הממצאים והקישורים"
          >
            <Search className="size-3.5" aria-hidden />
            {!compact && "ממצאים"}
          </button>
        </div>
      ) : (
        !data?.pending && <span className="text-muted">אין עדיין הצעת מחיר.</span>
      )}
      {!compact && (
        <>
          {s?.stale && <p className="mt-1 text-accent">הטקסט השתנה מאז שההצעה נעשתה. כדאי לבדוק שוב.</p>}
          {data?.error && !data.pending && <p className="mt-1 text-accent">הבדיקה האחרונה נכשלה: {data.error}</p>}
          <button type="button" disabled={busy || data?.pending} onClick={() => void act({ action: "run" })} className="mt-1.5 inline-flex items-center gap-1 text-muted hover:text-ink disabled:opacity-60">
            <RefreshCw className={cn("size-3.5", data?.pending && "animate-spin")} aria-hidden />
            {data?.pending ? "בודק מכירות קודמות…" : s ? "בדוק שוב" : "בדוק מחיר"}
          </button>
        </>
      )}
      {s && <Findings open={open} onClose={() => setOpen(false)} s={s} />}
    </div>
  );
}

function Findings({ open, onClose, s }: { open: boolean; onClose: () => void; s: NonNullable<Data["suggestion"]> }) {
  const r = s.result;
  const anchors = r.findings.filter((f) => f.anchor);
  return (
    <Dialog open={open} onClose={onClose} width="xl" title={`הצעת מחיר פתיחה: ${formatUsd(s.openingUsd)}`} description={`${CONFIDENCE[s.confidence ?? "low"]} · ${fmt.date(s.at)} · ${r.findings.length} מכירות להשוואה מבידספירט`}>
      <div className="space-y-4 text-[13px] leading-relaxed">
        <p>{r.reasoning}</p>
        {r.caveats && <p className="text-muted">מה לא ודאי: {r.caveats}</p>}
        {(r.lowUsd || r.highUsd) && (
          <p>
            מחיר מכירה צפוי: <span className="num">{r.lowUsd ?? "?"}$</span> עד <span className="num">{r.highUsd ?? "?"}$</span>
          </p>
        )}
        {r.provenance && (
          <p className="rounded-md bg-stone px-3 py-2">
            ייחוס: <b>{r.provenance.person}</b> ({r.provenance.kind}). עותק רגיל <span className="num">{r.provenance.plainCopyOpeningUsd ?? "?"}$</span>, תוספת ייחוס <span className="num">{r.provenance.premiumUsd ?? 0}$</span>.
            {r.provenance.basis ? ` ${r.provenance.basis}` : ""}
          </p>
        )}
        {anchors.length > 0 && (
          <section>
            <h3 className="mb-1 font-semibold">המכירות שעליהן נשען המחיר</h3>
            <List items={anchors} />
          </section>
        )}
        {(Object.keys(TIERS) as Tier[]).map((t) => {
          const items = r.findings.filter((f) => f.tier === t).sort((a, b) => (b.soldUsd ?? -1) - (a.soldUsd ?? -1));
          if (!items.length) return null;
          return (
            <details key={t} open={t === "A"}>
              <summary className="cursor-pointer font-semibold">
                {TIERS[t]} · {items.length} (נמכרו {items.filter((f) => f.soldUsd !== null).length})
              </summary>
              <List items={items} />
            </details>
          );
        })}
      </div>
    </Dialog>
  );
}

function List({ items }: { items: Finding[] }) {
  return (
    <ul className="divide-y divide-rule">
      {items.map((f) => (
        <li key={f.key} className="py-2">
          <a href={f.url} target="_blank" rel="noreferrer" className="inline-flex items-start gap-1 font-medium hover:underline">
            {f.title}
            <ExternalLink className="mt-1 size-3 shrink-0" aria-hidden />
          </a>
          <div className="text-muted">
            {f.house} · <span className="num">{f.date}</span>
          </div>
          <div>
            פתיחה <span className="num">{f.openingUsd === null ? "?" : `${f.openingUsd}$`}</span> · {f.soldUsd === null ? <span className="text-accent">לא נמכר</span> : <b className="num">נמכר ב-{f.soldUsd}$</b>}
          </div>
          {(f.anchor || f.differences) && <div className="text-ink-2">{f.anchor ?? f.differences}</div>}
          {f.featureGap === "they_have_more" && <div className="text-muted">יש בו משהו שאין אצלנו: לא נכנס לחישוב החציון.</div>}
        </li>
      ))}
    </ul>
  );
}
