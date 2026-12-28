"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Printer } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { ApiError, api, errorMessage } from "@/lib/api";
import { withPrintConfirmation } from "@/lib/print";

/**
 * "מדבקת משלוח": nothing is printed by the click that opens this window. It shows the sticker exactly as the label printer
 * will draw it (the same engine), lets the person change the name, address and phone for this print only, and prints on
 * the button below. The shipment itself is not changed.
 */
export function ShipmentLabelDialog({ shipmentId, number, recipient, onClose }: { shipmentId: string; number: number; recipient: { name: string; phone: string | null; address: string | null }; onClose: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(recipient.name ?? "");
  const [address, setAddress] = useState(recipient.address ?? "");
  const [phone, setPhone] = useState(recipient.phone ?? "");
  const [copies, setCopies] = useState(1);
  const [busy, setBusy] = useState(false);
  // the picture follows what is typed (after a short pause), drawn by the server from the same layout the printer gets
  const [shown, setShown] = useState({ name, address, phone });
  useEffect(() => {
    const t = setTimeout(() => setShown({ name, address, phone }), 350);
    return () => clearTimeout(t);
  }, [name, address, phone]);
  const src = `/api/shipments/${shipmentId}/label?${new URLSearchParams({ recipient: shown.name, address: shown.address, phone: shown.phone }).toString()}`;

  async function print() {
    if (busy) return;
    setBusy(true);
    const idemKey = crypto.randomUUID();
    try {
      const r = await withPrintConfirmation((confirm) =>
        api<{ jobs: { id: string; labelCount: number }[] }>("/api/print/jobs", {
          method: "POST",
          json: { items: [{ type: "SHIPMENT", id: shipmentId, edit: { recipient: name, address, phone } }], copies, idemKey, ...confirm },
        }),
      );
      if (!r) return;
      toast.success(copies === 1 ? "מדבקת המשלוח נשלחה להדפסה" : `${copies} מדבקות נשלחו להדפסה`, { detail: "ההדפסה תתבצע במדפסת התוויות" });
      onClose();
    } catch (err) {
      const noPrinter = err instanceof ApiError && /מדפסת/.test(err.message);
      toast.error(errorMessage(err), noPrinter ? { detail: "הגדרות ← מדפסת תוויות" } : undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      width="lg"
      title={`מדבקת משלוח ${number}`}
      footer={
        <>
          <label className="me-auto flex items-center gap-2 text-[13px]">
            עותקים
            <Input type="number" min={1} max={20} value={copies} onChange={(e) => setCopies(Math.min(20, Math.max(1, Number(e.target.value) || 1)))} className="w-16" aria-label="מספר עותקים" />
          </label>
          <Button onClick={onClose}>ביטול</Button>
          <Button variant="primary" icon={<Printer />} loading={busy} disabled={!name.trim()} onClick={() => void print()}>
            הדפסה
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="rounded-lg bg-stone-2/60 p-3 text-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={src} alt="תצוגה מקדימה של המדבקה" className="mx-auto max-h-64 max-w-full rounded bg-white shadow-card" data-testid="shipment-label-preview" />
          <p className="mt-1.5 text-[12px] text-muted">כך תיראה המדבקה בהדפסה</p>
        </div>
        <Field label="שם הנמען">
          {(f) => <Input {...f} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />}
        </Field>
        <Field label="כתובת">
          {(f) => <Textarea {...f} value={address} onChange={(e) => setAddress(e.target.value)} rows={2} maxLength={600} />}
        </Field>
        <Field label="טלפון">
          {(f) => <Input {...f} value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={60} dir="ltr" className="text-start" />}
        </Field>
        <p className="text-[12px] text-muted">השינויים כאן חלים על ההדפסה בלבד, ופרטי המשלוח והלקוח לא משתנים.</p>
      </div>
    </Dialog>
  );
}

/**
 * The small "מדבקה" button next to a shipment anywhere in the lists: opens the sticker window (it loads the shipment's
 * recipient itself). Nothing is printed until the print button inside the window.
 */
export function ShipmentLabelButton({ shipmentId, className }: { shipmentId: string; className?: string }) {
  const toast = useToast();
  const [data, setData] = useState<{ number: number; recipient: { name: string; phone: string | null; address: string | null } } | null>(null);
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    try {
      const r = await api<{ shipment: { number: number; recipient: { name: string; phone: string | null; address: string | null } } }>(`/api/shipments/${shipmentId}`);
      setData({ number: r.shipment.number, recipient: r.shipment.recipient });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button size="sm" icon={<Printer />} loading={busy} onClick={() => void open()} className={className} title="מדבקת משלוח להדפסה" data-testid="shipment-label-button">
        מדבקה
      </Button>
      {data && <ShipmentLabelDialog shipmentId={shipmentId} number={data.number} recipient={data.recipient} onClose={() => setData(null)} />}
    </>
  );
}

/**
 * The sticker for a book that has no shipment yet: opens the sticker window at once. The shipment (one book, the
 * buyer's other books stay untouched) is made when the window opens, because the sticker carries the shipment number.
 */
export function NewShipmentLabelButton({ customerId, purchaseId, className }: { customerId: string; purchaseId: string; className?: string }) {
  const toast = useToast();
  const router = useRouter();
  const [data, setData] = useState<{ id: string; number: number; recipient: { name: string; phone: string | null; address: string | null } } | null>(null);
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    try {
      const made = await api<{ shipment: { id: string } }>("/api/shipments", { method: "POST", json: { customerId, purchaseIds: [purchaseId], method: "CARRIER", confirmPartial: true } });
      const r = await api<{ shipment: { number: number; recipient: { name: string; phone: string | null; address: string | null } } }>(`/api/shipments/${made.shipment.id}`);
      setData({ id: made.shipment.id, number: r.shipment.number, recipient: r.shipment.recipient });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button size="sm" icon={<Printer />} loading={busy} onClick={() => void open()} className={className} title="מדבקת משלוח להדפסה" data-testid="new-shipment-label-button">
        מדבקה
      </Button>
      {data && <ShipmentLabelDialog shipmentId={data.id} number={data.number} recipient={data.recipient} onClose={() => { setData(null); router.refresh(); }} />}
    </>
  );
}
