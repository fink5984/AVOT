"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { formatUsd, parseUsd } from "@/lib/money";

const asText = (price: string | null) => (price ? price.replace(/\.00$/, "") : "");

/**
 * "מחיר פתיחה" of the book's lot, in dollars: what the staff set is shown, and the consignor may set, change or clear it. Saved
 * only by the button (never while typing). The staff see in the price history that it was the consignor.
 */
export function PortalPrice({ bookId, data }: { bookId: string; data: { price: string | null; version: number; editable: boolean; books: number } | null }) {
  const router = useRouter();
  const toast = useToast();
  const [text, setText] = useState(asText(data?.price ?? null));
  const [busy, setBusy] = useState(false);
  // a new price from the server (the staff changed it) replaces the field
  useEffect(() => setText(asText(data?.price ?? null)), [data?.price, data?.version]);

  async function save() {
    let price: string | null;
    try {
      price = parseUsd(text.trim());
    } catch (e) {
      toast.error((e as Error).message);
      return;
    }
    setBusy(true);
    try {
      await api(`/api/portal/books/${bookId}/price`, { method: "PATCH", json: { price, expectedVersion: data!.version } });
      toast.success(price === null ? "מחיר הפתיחה נמחק" : "מחיר הפתיחה נשמר");
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  const changed = text.trim() !== asText(data?.price ?? null);
  return (
    <section className="card overflow-hidden" data-testid="portal-price">
      <h2 className="border-b border-rule px-5 py-3 text-[15px] font-semibold">מחיר פתיחה</h2>
      <div className="space-y-2 px-5 py-4 text-[13px]">
        {!data ? (
          <p className="text-muted">הספר עדיין לא שובץ בקטלוג. אפשר יהיה לקבוע מחיר פתיחה אחרי השיבוץ.</p>
        ) : !data.editable ? (
          <p>
            <span className="num text-lg font-semibold">{formatUsd(data.price)}</span>
            <span className="ms-2 text-muted">הפריט כבר הוצע למכירה, ולכן המחיר אינו ניתן לשינוי.</span>
          </p>
        ) : (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (changed) void save();
            }}
          >
            <span className="text-faint" aria-hidden>
              $
            </span>
            <Input dir="ltr" inputMode="decimal" className="w-36" value={text} onChange={(e) => setText(e.target.value)} placeholder="ללא מחיר" aria-label="מחיר פתיחה בדולרים" />
            <Button type="submit" variant="primary" loading={busy} disabled={!changed}>
              שמירת מחיר
            </Button>
          </form>
        )}
        {data && data.books > 1 && <p className="text-muted">המחיר הוא לכל הפריט בקטלוג, הכולל {data.books} ספרים שלכם.</p>}
      </div>
    </section>
  );
}
