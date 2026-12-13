"use client";

import { Input, Field } from "@/components/ui/field";
import { Badge } from "@/components/ui/badge";
import { EXPLAIN_RATE, formatRate, parseRate, splitHammer } from "@/lib/commission";
import { formatUsd } from "@/lib/money";

export const Money = ({ v, fallback = "—" }: { v: string | null | undefined; fallback?: string }) => (
  <bdi className="num" dir="ltr">
    {formatUsd(v, fallback)}
  </bdi>
);

/** what a rate does to a sale of $100, computed by the same function the server uses */
export function RateExample({ rate }: { rate: string }) {
  let split: { commission: string; net: string } | null = null;
  try {
    const r = parseRate(rate);
    if (r !== null) split = splitHammer("100.00", r);
  } catch {
    split = null;
  }
  if (!split) return null;
  return (
    <div className="rounded-md border border-rule bg-stone-2 px-3 py-2 text-[12.5px]" data-testid="rate-example">
      פריט שנמכר ב-<Money v="100.00" />: לבית המכירות <b><Money v={split.commission} /></b> · למפקיד <b><Money v={split.net} /></b>
    </div>
  );
}

export function RateField({ value, onChange, label = "עמלת מוכר (%)", autoFocus }: { value: string; onChange: (v: string) => void; label?: string; autoFocus?: boolean }) {
  let error: string | null = null;
  try {
    parseRate(value);
  } catch (e) {
    error = (e as Error).message;
  }
  return (
    <div className="space-y-2">
      <Field label={label} hint={EXPLAIN_RATE} error={error}>
        {(p) => <Input {...p} inputMode="decimal" dir="ltr" className="num max-w-32 text-end" value={value} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} />}
      </Field>
      <RateExample rate={value} />
    </div>
  );
}

export const validRate = (v: string) => {
  try {
    return parseRate(v) !== null;
  } catch {
    return false;
  }
};

export function CommissionBadge({ rate, source }: { rate: string | null; source: "DEFAULT" | "CUSTOM" | null }) {
  if (rate === null) return <Badge tone="warn">חסרה עמלה</Badge>;
  return (
    <Badge tone={source === "CUSTOM" ? "accent" : "neutral"} dot={source === "CUSTOM"}>
      <span className="num">{formatRate(rate)}</span>
      {source === "CUSTOM" ? "מיוחדת" : "ברירת מחדל"}
    </Badge>
  );
}

/** a client-made id of one action, so a double click or a retry does it once */
export const newOpId = () => crypto.randomUUID();
