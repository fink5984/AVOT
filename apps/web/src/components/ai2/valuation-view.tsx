"use client";

import { ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { MATCH_LABEL, SOLD_LABEL, VERIFICATION_LABEL } from "@/server/ai/valuation";
import type { ValuationDto } from "@/server/services/valuations";

/* The internal price estimate: range, recommended starting price, confidence, comparables with direct links. */

const CONFIDENCE: Record<string, string> = { high: "גבוהה", medium: "בינונית", low: "נמוכה" };
const money = (n: number | null, currency: string) => (n === null ? "-" : `${currency === "USD" ? "$" : currency === "ILS" ? "₪" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : ""}${n.toLocaleString("en-US")}${["USD", "ILS", "EUR", "GBP"].includes(currency) ? "" : ` ${currency}`}`);

export function ValuationView({ v }: { v: ValuationDto }) {
  return (
    <div className="space-y-3" data-testid="valuation">
      {v.stale && <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">לא עדכני: {v.stale}</p>}
      {v.status === "OK" ? (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Num label="טווח שווי" value={`${money(v.low, v.currency)} - ${money(v.high, v.currency)}`} />
          <Num label="שווי מרכזי" value={money(v.mid, v.currency)} />
          <Num label="מחיר פתיחה מומלץ" value={money(v.opening, v.currency)} />
          <Num label="רמת ביטחון" value={v.confidence ? (CONFIDENCE[v.confidence] ?? v.confidence) : "-"} />
        </dl>
      ) : (
        <p className="text-[13px] font-medium text-ink">אין מספיק מידע להערכת שווי</p>
      )}
      {v.warning && <p className="text-[12.5px] text-warn">{v.warning}</p>}
      {v.rationale && <p className="text-[13px] leading-relaxed text-ink-2">{v.rationale}</p>}
      {(v.factorsUp.length > 0 || v.factorsDown.length > 0) && (
        <div className="grid gap-3 text-[12.5px] sm:grid-cols-2">
          {v.factorsUp.length > 0 && (
            <div>
              <div className="font-medium text-green-2">מעלים את השווי</div>
              <ul className="list-disc ps-4 text-ink-2">{v.factorsUp.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </div>
          )}
          {v.factorsDown.length > 0 && (
            <div>
              <div className="font-medium text-danger">מפחיתים</div>
              <ul className="list-disc ps-4 text-ink-2">{v.factorsDown.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </div>
          )}
        </div>
      )}
      <div>
        <div className="mb-1 text-[12.5px] font-medium text-ink-2">
          פריטי השוואה (<span className="num">{v.comparables.length}</span>)
        </div>
        {v.comparables.length === 0 ? (
          <p className="text-[12.5px] text-muted">לא נמצאו מכירות קודמות.</p>
        ) : (
          <ul className="divide-y divide-rule rounded-md border border-rule">
            {v.comparables.map((c, i) => (
              <li key={`${c.id}-${i}`} className="px-3 py-2 text-[12.5px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink">
                    {c.url ? (
                      <a href={c.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">
                        {c.house}
                        <ExternalLink className="size-3" aria-hidden />
                      </a>
                    ) : (
                      c.house
                    )}
                    {c.saleName ? ` · ${c.saleName}` : ""}
                    {c.lot ? ` · לוט ${c.lot}` : ""}
                    {c.saleDate ? <span className="text-muted"> · {c.saleDate}</span> : null}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <Badge tone={c.sold === "sold" ? "green" : c.sold === "unsold" ? "warn" : "neutral"}>{SOLD_LABEL[c.sold]}</Badge>
                    <Badge tone={c.match === "same_copy" || c.match === "same_edition" ? "info" : "neutral"} dot={false}>{MATCH_LABEL[c.match]}</Badge>
                  </span>
                </div>
                <div className="text-ink-2">{c.description}</div>
                <div className="mt-0.5 flex flex-wrap gap-x-3 text-muted">
                  <span>
                    מחיר פתיחה: <span className="num">{money(c.openingPrice, c.currency)}</span>
                  </span>
                  <span className="text-ink">
                    מחיר פטיש: <span className="num">{money(c.hammerPrice, c.currency)}</span>
                  </span>
                  {c.totalPrice !== null && (
                    <span>
                      כולל עמלה: <span className="num">{money(c.totalPrice, c.currency)}</span>
                    </span>
                  )}
                  <span>{VERIFICATION_LABEL[c.verification]}</span>
                </div>
                {c.differences && <div className="text-muted">הבדלים: {c.differences}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="text-[11.5px] text-muted">המלצה פנימית בלבד. מחיר פתיחה אינו מחיר מכירה. מחיר הפתיחה בקטלוג נקבע רק על ידי אדם.</p>
    </div>
  );
}

function Num({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-stone-2 px-3 py-2">
      <dt className="text-[11.5px] text-muted">{label}</dt>
      <dd className="num text-[15px] font-semibold text-ink">{value}</dd>
    </div>
  );
}
