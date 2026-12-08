"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";

/** Shown right after a catalog is created: its sale on Bidspirit is opened and linked in one step. */
export function NewSaleDialog({ catalogId, name, number, date, blockers }: { catalogId: string; name: string; number: string; date: string | null; blockers: string[] }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ name, number, date: date ?? "", time: "19:00" });

  const close = () => {
    setOpen(false);
    router.replace(`/catalogs/${catalogId}`, { scroll: false });
  };
  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/api/catalogs/${catalogId}/bidspirit/create`, { method: "POST", json: form });
      toast.success("המכירה נפתחה בביטספיריט וקושרה לקטלוג");
      close();
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="פתיחת המכירה בביטספיריט"
      description="המכירה תיפתח גלויה (לא מוסתרת), בדולר, ותקושר לקטלוג. כל פריט שיאושר יעלה אליה לבד."
      footer={
        <>
          <Button type="submit" form="new-sale-form" variant="primary" loading={busy} disabled={blockers.length > 0 || !form.date}>
            פתיחה וקישור
          </Button>
          <Button onClick={close}>לא עכשיו</Button>
        </>
      }
    >
      {blockers.length > 0 && (
        <p className="mb-3 rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">
          אי אפשר לפתוח מכירה כרגע: {blockers.join(". ")}.{" "}
          <Link href="/settings/integrations" className="font-medium underline">
            להגדרות החיבור
          </Link>
        </p>
      )}
      <form id="new-sale-form" onSubmit={create} className="grid gap-3 sm:grid-cols-2">
        <Field label="שם המכירה" required>
          {(p) => <Input {...p} required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}
        </Field>
        <Field label="מספר מכירה" required>
          {(p) => <Input {...p} required dir="ltr" value={form.number} onChange={(e) => setForm({ ...form, number: e.target.value })} />}
        </Field>
        <Field label="תאריך" required>
          {(p) => <Input {...p} required type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />}
        </Field>
        <Field label="שעה" required>
          {(p) => <Input {...p} required type="time" value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} />}
        </Field>
        {error && (
          <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger sm:col-span-2" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
