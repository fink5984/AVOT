"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, errorMessage } from "@/lib/api";
import { fmt } from "@/i18n";
import { formatRate } from "@/lib/commission";
import { formatUsd } from "@/lib/money";

interface Event {
  id: string;
  action: string;
  at: string;
  user: string | null;
  item: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
  batchId: string | null;
}

const LABEL: Record<string, string> = {
  "commission.default_applied": "עמלת ברירת מחדל הוחלה",
  "commission.set": "נקבעה עמלה מיוחדת",
  "commission.reset_default": "הוחזרה לברירת המחדל",
  "commission.removed": "העמלה הוסרה",
  "commission.consignor_changed": "הספר עבר למפקיד אחר",
  "agreement.default_changed": "שונתה עמלת ברירת המחדל",
  "agreement.document_added": "נוסף מסמך הסכם",
  "payment.document_added": "צורף מסמך תשלום",
  "lot.terms_changed": "שונו תנאי לוט משולב",
  "catalog.terms_locked": "תנאי העמלה של קטלוג ננעלו",
  "catalog.terms_unlocked": "נעילת קטלוג נפתחה",
  "settlement.created": "נוצרה טיוטת התחשבנות",
  "settlement.recalculated": "התחשבנות חושבה מחדש",
  "settlement.approved": "התחשבנות אושרה",
  "settlement.cancelled": "התחשבנות בוטלה",
  "settlement.adjusted": "התאמה כספית",
  "settlement.report_produced": "הופק דוח",
  "payment.recorded": "נרשם תשלום",
  "payment.voided": "תשלום בוטל",
};

function change(e: Event): string {
  const rate = (o: Record<string, unknown> | null) => (o && "rate" in o ? formatRate(o.rate as string | null, "ללא") : null);
  const before = rate(e.before);
  const after = rate(e.after);
  if (before !== null && after !== null) return `${before} ← ${after}`;
  if (after !== null) return after;
  const amount = (e.after?.amount ?? e.before?.amount ?? e.after?.netTotal) as string | undefined;
  return amount ? formatUsd(amount) : "";
}

/** The financial history (only for people who may see it: the server decides). */
export function HistoryList({ consignorId, settlementId, refresh = 0 }: { consignorId?: string; settlementId?: string; refresh?: number }) {
  const [events, setEvents] = useState<Event[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const query = settlementId ? `settlementId=${settlementId}` : `consignorId=${consignorId}`;

  useEffect(() => setPage(1), [query, refresh]);
  useEffect(() => {
    setLoading(true);
    void api<{ events: Event[]; total: number }>(`/api/finance/history?${query}&page=${page}`).then(
      (r) => {
        setEvents((old) => (page === 1 ? r.events : [...old, ...r.events]));
        setTotal(r.total);
        setError(null);
        setLoading(false);
      },
      (e) => {
        setError(errorMessage(e));
        setLoading(false);
      },
    );
  }, [query, page, refresh]);

  if (error) return <p className="px-4 py-3 text-[13px] text-danger">{error}</p>;
  if (!events.length) return <p className="px-4 py-3 text-[13px] text-muted">{loading ? "טוען…" : "אין עדיין רשומות"}</p>;
  return (
    <div>
      <ul className="divide-y divide-rule text-[12.5px]" data-testid="finance-history">
        {events.map((e) => (
          <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 px-4 py-2">
            <span className="num text-muted">{fmt.dateTime(e.at)}</span>
            <span className="font-medium">{LABEL[e.action] ?? e.action}</span>
            {e.item && <span className="num font-mono">{e.item}</span>}
            <span className="num">{change(e)}</span>
            {e.reason && <span className="text-ink-2">סיבה: {e.reason}</span>}
            <span className="ms-auto text-muted">{e.user}</span>
          </li>
        ))}
      </ul>
      {events.length < total && (
        <div className="px-4 py-2">
          <Button size="sm" loading={loading} onClick={() => setPage((p) => p + 1)}>
            טעינת רשומות נוספות
          </Button>
        </div>
      )}
    </div>
  );
}
