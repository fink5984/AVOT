"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { formatRate } from "@/lib/commission";
import { RateField, validRate } from "./shared";

interface LotTermsData {
  lotId: string;
  lotNumber: number;
  catalogNumber: string;
  title: string;
  locked: string | null;
  compositionVersion: number;
  members: { itemId: string; inventoryNumber: string; title: string; rate: string | null }[];
  config: { method: "LOT_RATE" | "SPLIT"; rate: string | null; shares: Record<string, string> | null; compositionVersion: number } | null;
  terms: { ok: boolean; message?: string };
}

/** How a combined lot is settled: one agreed rate for the lot, or an agreed division of the price between the books. */
export function LotTermsDialog({ lotId, canEdit, canCorrect, onClose, onSaved }: { lotId: string | null; canEdit: boolean; canCorrect: boolean; onClose: () => void; onSaved?: () => void }) {
  const toast = useToast();
  const [data, setData] = useState<LotTermsData | null>(null);
  const [method, setMethod] = useState<"ITEMS" | "LOT_RATE" | "SPLIT">("ITEMS");
  const [rate, setRate] = useState("");
  const [shares, setShares] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setData(null);
    if (!lotId) return;
    void api<LotTermsData>(`/api/finance/lots/${lotId}/terms`).then(
      (d) => {
        const current = d.config && d.config.compositionVersion === d.compositionVersion ? d.config : null;
        setData(d);
        setMethod(current?.method ?? "ITEMS");
        setRate(current?.rate ?? "");
        setShares(current?.shares ?? {});
        setReason("");
      },
      (e) => {
        toast.error(errorMessage(e));
        onClose();
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotId]);

  const sum = data ? data.members.reduce((a, m) => a + (Number(shares[m.itemId]) || 0), 0) : 0;
  const locked = !!data?.locked;
  const ready = !!data && (method === "ITEMS" || (method === "LOT_RATE" ? validRate(rate) : Math.abs(sum - 100) < 1e-9)) && (!locked || (canCorrect && reason.trim().length > 1));

  async function save() {
    if (!data) return;
    setBusy(true);
    try {
      await api(`/api/finance/lots/${data.lotId}/terms`, {
        method: "PUT",
        json: { method: method === "ITEMS" ? null : method, rate: method === "LOT_RATE" ? rate : null, shares: method === "SPLIT" ? shares : null, compositionVersion: data.compositionVersion, reason: reason || null },
      });
      toast.success("תנאי ההתחשבנות של הלוט נשמרו");
      onSaved?.();
      onClose();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const option = (value: typeof method, title: string, text: string) => (
    <label className="flex cursor-pointer gap-2.5 rounded-md border border-rule px-3 py-2 has-[:checked]:border-ink/50 has-[:checked]:bg-stone-2">
      <input type="radio" name="lot-method" className="mt-1 accent-[var(--color-ink)]" checked={method === value} onChange={() => setMethod(value)} disabled={!canEdit} />
      <span>
        <span className="block text-[13.5px] font-medium">{title}</span>
        <span className="block text-[12.5px] text-muted">{text}</span>
      </span>
    </label>
  );

  return (
    <Dialog
      open={!!lotId}
      onClose={onClose}
      title={data ? `תנאי התחשבנות ללוט ${data.lotNumber} (קטלוג ${data.catalogNumber})` : "תנאי התחשבנות ללוט"}
      description="לוט משולב נמכר במחיר פטיש אחד. אם לספרים עמלות שונות, צריך לקבוע איך מחשבים. אין ממוצע אוטומטי."
      width="lg"
      footer={
        canEdit ? (
          <>
            <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void save()} data-testid="lot-terms-save">
              שמירה
            </Button>
            <Button onClick={onClose}>ביטול</Button>
          </>
        ) : undefined
      }
    >
      {!data ? (
        <p className="py-6 text-center text-[13px] text-muted" role="status">
          טוען…
        </p>
      ) : (
        <div className="space-y-3">
          {data.locked && (
            <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
              {data.locked}. {canCorrect ? "שינוי יירשם כתיקון, עם סיבה." : "אין לך הרשאה לתקן."}
            </p>
          )}
          {!data.terms.ok && <p className="rounded-md bg-danger-soft px-3 py-2 text-[12.5px] text-danger">{data.terms.message}</p>}
          <ul className="divide-y divide-rule rounded-md border border-rule text-[13px]">
            {data.members.map((m) => (
              <li key={m.itemId} className="flex items-center gap-3 px-3 py-2">
                <span className="num font-mono text-[12px] text-muted">{m.inventoryNumber}</span>
                <span className="min-w-0 flex-1 truncate">{m.title}</span>
                <span className="num">{formatRate(m.rate)}</span>
                {method === "SPLIT" && (
                  <label className="flex items-center gap-1">
                    <Input dir="ltr" inputMode="decimal" aria-label={`אחוז חלוקה: ${m.inventoryNumber}`} className="num h-8 w-24 text-end" value={shares[m.itemId] ?? ""} onChange={(e) => setShares((s) => ({ ...s, [m.itemId]: e.target.value }))} disabled={!canEdit} />
                    <span className="text-muted">% מהמחיר</span>
                  </label>
                )}
              </li>
            ))}
          </ul>
          {method === "SPLIT" && (
            <p className={Math.abs(sum - 100) < 1e-9 ? "text-[12.5px] text-green-2" : "text-[12.5px] text-danger"} role="status">
              סך החלוקה: <span className="num">{Math.round(sum * 10000) / 10000}%</span> (חייב להיות 100%)
            </p>
          )}
          <div className="space-y-2">
            {option("ITEMS", "לפי העמלות של הספרים", "מתאים רק כשלכל הספרים אותה עמלה. העמלה מחושבת פעם אחת על המחיר הכולל.")}
            {option("LOT_RATE", "עמלת מוכר מוסכמת לכל הלוט", "אחוז אחד על כל מחיר הפטיש. העמלות של הספרים עצמם נשמרות.")}
            {option("SPLIT", "חלוקת מחיר המכירה בין הספרים", "לכל ספר אחוז מוסכם מהמחיר, ועליו העמלה שלו.")}
          </div>
          {method === "LOT_RATE" && <RateField value={rate} onChange={setRate} label="עמלת מוכר ללוט (%)" />}
          {locked && canCorrect && (
            <Field label="סיבת התיקון" required>
              {(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}
            </Field>
          )}
        </div>
      )}
    </Dialog>
  );
}
