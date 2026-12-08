"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import type { ConsignorSellers } from "@/server/bidspirit/sellers";
import type { RemoteSeller } from "@/server/bidspirit/platform";

/**
 * Which Bidspirit seller is this consignor: chosen from the house's sellers list, or opened there. `data` is what
 * GET /api/consignors/:id/bidspirit answered; the first connected house that still has no seller is shown first.
 */
export function SellerDialog({ data, onClose, startNew, startHouse }: { data: ConsignorSellers; onClose: () => void; startNew?: boolean; startHouse?: string }) {
  const toast = useToast();
  const first = data.houses.find((h) => h.houseId === startHouse) ?? data.houses.find((h) => !h.link) ?? data.houses[0]!;
  const [houseId, setHouseId] = useState(first.houseId);
  const house = data.houses.find((h) => h.houseId === houseId)!;
  const [sellers, setSellers] = useState<RemoteSeller[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState("");
  const [creating, setCreating] = useState(!!startNew && !first.link);
  const [busy, setBusy] = useState(false);
  const [name] = useState(() => {
    const parts = data.consignor.name.trim().split(/\s+/);
    return { firstName: parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0]!, lastName: parts.length > 1 ? parts.at(-1)! : "" };
  });
  const [form, setForm] = useState({ ...name, phone: data.consignor.phone ?? "", email: data.consignor.email ?? "", notes: data.consignor.notes ?? "", vatRule: "" });
  const base = `/api/consignors/${data.consignor.id}/bidspirit`;

  useEffect(() => {
    let live = true;
    setSellers(null);
    setError(null);
    setChosen("");
    api<{ sellers: RemoteSeller[] }>(`${base}/sellers?houseId=${houseId}`).then(
      (r) => live && setSellers(r.sellers),
      (err) => live && setError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, [base, houseId]);

  async function send(body: object, done: string) {
    setBusy(true);
    setError(null);
    try {
      await api(base, { method: "POST", json: { houseId, ...body } });
      toast.success(done);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (sellers ?? []).filter((s) => words.every((w) => `${s.firstName} ${s.lastName} ${s.phone} ${s.email} ${s.id}`.toLowerCase().includes(w)));

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={creating ? "פתיחת מוכר חדש בביטספיריט" : "מוכר בביטספיריט"}
      description={`מפקיד: ${data.consignor.name}${house.link ? ` · משויך כעת ל${house.link.name}` : ""}`}
      footer={
        <>
          {creating ? (
            <Button type="submit" form="new-seller-form" variant="primary" loading={busy} disabled={house.createBlockers.length > 0 || !form.vatRule}>
              פתיחה ושיוך
            </Button>
          ) : (
            <Button variant="primary" loading={busy} disabled={!chosen} onClick={() => void send({ action: "link", sellerId: chosen }, "המפקיד שויך למוכר")}>
              שיוך למוכר שנבחר
            </Button>
          )}
          {creating ? (
            <Button disabled={busy} onClick={() => setCreating(false)}>
              חזרה לרשימה
            </Button>
          ) : (
            !house.link && (
              <Button disabled={busy} onClick={() => setCreating(true)}>
                לא ברשימה: מוכר חדש
              </Button>
            )
          )}
          {house.link && !creating && (
            <Button disabled={busy} onClick={() => void send({ action: "unlink" }, "השיוך נותק")}>
              ביטול שיוך
            </Button>
          )}
          <Button disabled={busy} onClick={onClose}>
            לא עכשיו
          </Button>
        </>
      }
    >
      <div className="space-y-3" data-testid="seller-dialog">
        {data.houses.length > 1 && (
          <Field label="בית מכירות">
            {(p) => (
              <Select {...p} value={houseId} onChange={(e) => setHouseId(e.target.value)}>
                {data.houses.map((h) => (
                  <option key={h.houseId} value={h.houseId}>
                    {h.houseName}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {!house.sends && <p className="rounded-md bg-info-soft px-3 py-2 text-[13px] text-info">השיוך יישמר. סנכרון לביטספיריט החי יתאפשר אחרי ניסוי שמאמת שיוך מוכר לפריט.</p>}

        {creating ? (
          <form
            id="new-seller-form"
            className="grid gap-3 sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void send({ action: "create", ...form }, "המוכר נפתח בביטספיריט ושויך");
            }}
          >
            {house.createBlockers.length > 0 && <p className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn sm:col-span-2">אי אפשר לפתוח מוכר כרגע: {house.createBlockers.join(". ")}</p>}
            <Field label="שם פרטי" required>
              {(p) => <Input {...p} required value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} />}
            </Field>
            <Field label="שם משפחה" required>
              {(p) => <Input {...p} required value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />}
            </Field>
            <Field label="טלפון">
              {(p) => <Input {...p} dir="ltr" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />}
            </Field>
            <Field label="דוא״ל">
              {(p) => <Input {...p} dir="ltr" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
            </Field>
            <Field label="הערות" className="sm:col-span-2">
              {(p) => <Textarea {...p} rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />}
            </Field>
            <Field label="מע״מ" required className="sm:col-span-2">
              {(p) => (
                <Select {...p} required value={form.vatRule} onChange={(e) => setForm({ ...form, vatRule: e.target.value })}>
                  <option value="">בחרו</option>
                  <option value="EXEMPTED_FROM_VAT">פטור ממע״מ</option>
                  <option value="SHOULD_ADD_VAT">להוסיף מע״מ</option>
                </Select>
              )}
            </Field>
            <p className="text-[12.5px] text-warn sm:col-span-2">העמלה עדיין לא נשלחת מאבות: אחרי הפתיחה יש לקבוע אותה בביטספיריט.</p>
          </form>
        ) : (
          <>
            <Field label="חיפוש לפי שם, טלפון או דוא״ל">{(p) => <Input {...p} autoFocus value={search} onChange={(e) => setSearch(e.target.value)} />}</Field>
            {!sellers && !error && <p className="text-[13px] text-muted">קורא את רשימת המוכרים מביטספיריט…</p>}
            {sellers && (
              <ul className="max-h-64 divide-y divide-rule overflow-y-auto rounded-lg border border-rule" role="listbox" aria-label="מוכרים בביטספיריט">
                {shown.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={chosen === s.id}
                      onClick={() => setChosen(s.id)}
                      className={`flex w-full flex-wrap items-center gap-x-3 px-3 py-2 text-start text-[13.5px] hover:bg-stone-2 ${chosen === s.id ? "bg-accent-soft" : ""}`}
                    >
                      <span className="font-medium">
                        {s.firstName} {s.lastName}
                      </span>
                      <span className="num text-muted" dir="ltr">
                        {[s.phone, s.email].filter(Boolean).join(" · ")}
                      </span>
                      <span className="num ms-auto text-[12px] text-muted">{s.id}</span>
                    </button>
                  </li>
                ))}
                {!shown.length && <li className="px-3 py-3 text-[13px] text-muted">אין מוכר מתאים.</li>}
              </ul>
            )}
          </>
        )}
        {error && (
          <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
