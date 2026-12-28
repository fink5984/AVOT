"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { StageBadge } from "./status";

interface Book {
  purchaseId: string;
  lotNumber: number;
  inventoryNumber: string;
  title: string;
  thumbAssetId?: string | null;
  released: boolean;
  stage: string;
  location?: string | null;
}

/**
 * Confirming picking (or packing) without the handheld, for the whole buyer: all the buyer's waiting books in one list with
 * a checkbox each. The lot that was clicked is ticked; the others that wait for the same step can be ticked too.
 * Books that are not at this step yet are shown (so the picker sees the whole order) but cannot be ticked.
 */
export function FulfilDialog({ onClose, customerId, customerName, focusPurchaseId, step }: { onClose: () => void; customerId: string; customerName: string; focusPurchaseId: string; step: "pick" | "pack" }) {
  const router = useRouter();
  const toast = useToast();
  const waiting = step === "pick" ? "AWAITING_PICK" : "PICKED";
  const [books, setBooks] = useState<Book[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set([focusPurchaseId]));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ books: Book[] }>(`/api/shipping-hint?customerId=${customerId}`)
      .then((r) => setBooks(r.books))
      .catch((err) => toast.error(errorMessage(err)));
  }, [customerId, toast]);

  const lots = useMemo(() => {
    const m = new Map<string, Book[]>();
    for (const b of books ?? []) m.set(b.purchaseId, [...(m.get(b.purchaseId) ?? []), b]);
    return [...m.values()];
  }, [books]);
  const eligible = lots.filter((l) => l.some((b) => b.stage === waiting));
  const allOn = eligible.length > 0 && eligible.every((l) => picked.has(l[0]!.purchaseId));
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  async function confirm() {
    if (busy || picked.size === 0) return;
    setBusy(true);
    try {
      const r = await api<{ done: unknown[]; failed: { message: string }[] }>("/api/purchases/fulfil", { method: "POST", json: { purchaseIds: [...picked] } });
      if (r.failed.length) toast.error(r.failed[0]!.message);
      if (r.done.length) toast.success(step === "pick" ? `${r.done.length} לוטים סומנו כלוקטו` : `${r.done.length} לוטים סומנו כנארזו`);
      onClose();
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      width="lg"
      title={`${step === "pick" ? "אישור ליקוט" : "אישור אריזה"} · ${customerName}`}
      footer={
        <>
          <Button onClick={onClose}>ביטול</Button>
          <Button variant="primary" loading={busy} disabled={picked.size === 0} onClick={() => void confirm()}>
            {step === "pick" ? `אישור - לוקטו (${picked.size})` : `אישור - נארזו (${picked.size})`}
          </Button>
        </>
      }
    >
      {books === null ? (
        <p className="py-6 text-center text-muted">טוען…</p>
      ) : (
        <div className="space-y-3">
          {step === "pick" && <p className="text-[12.5px] text-muted">הספרים המסומנים יסומנו כלוקטו ויורדו מהמדף.</p>}
          {eligible.length > 1 && (
            <label className="flex cursor-pointer items-center gap-3 rounded-lg bg-stone-2/70 px-3.5 py-2.5 text-[13.5px] font-medium" data-testid="pick-all-of-buyer">
              <input
                type="checkbox"
                checked={allOn}
                ref={(el) => {
                  if (el) el.indeterminate = !allOn && picked.size > 0;
                }}
                onChange={() => setPicked(allOn ? new Set() : new Set(eligible.map((l) => l[0]!.purchaseId)))}
                className="size-4 accent-[var(--color-ink)]"
              />
              <span>כל הפריטים של הקונה</span>
              <span className="num ms-auto text-[12.5px] font-normal text-muted">{eligible.length} לוטים</span>
            </label>
          )}
          <ul className="divide-y divide-rule overflow-hidden rounded-lg border border-rule">
            {lots.map((l) => {
              const first = l[0]!;
              const ok = l.some((b) => b.stage === waiting);
              return (
                <li key={first.purchaseId} className={cn("flex items-start gap-3 px-3.5 py-2.5 text-[13.5px]", !ok && "bg-stone-2/60 text-muted")}>
                  <input type="checkbox" disabled={!ok} checked={picked.has(first.purchaseId)} onChange={() => toggle(first.purchaseId)} aria-label={`בחירת פריט ${first.lotNumber}`} className="mt-1 size-4 accent-[var(--color-ink)]" />
                  <span className="block size-11 shrink-0 overflow-hidden rounded bg-stone ring-1 ring-rule">{first.thumbAssetId && <img src={`/api/assets/${first.thumbAssetId}/thumb`} alt="" loading="lazy" className="size-full object-cover" />}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="num font-semibold">{first.lotNumber}</span>
                      <span className="truncate font-medium">{l.map((b) => b.title).join(" · ")}</span>
                    </div>
                    <div className="num text-[12px] text-muted">{l.map((b) => b.inventoryNumber).join(" · ")}</div>
                    <div className="mt-1">
                      <StageBadge stage={first.stage} released={first.released} />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Dialog>
  );
}
