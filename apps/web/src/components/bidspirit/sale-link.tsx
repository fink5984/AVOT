"use client";

import { useState } from "react";
import { Link2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input, Select } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import type { CatalogSyncOverview } from "@/server/bidspirit/views";
import type { SaleInspection } from "@/server/bidspirit/sales";

type SaleRow = { id: string; number: string | null; name: string | null; date: string | null; linkedCatalog: { number: string } | null };

/** The first step: a new sale, or an existing one that is read and checked before it is linked. */
export function SaleLinkPanel({ overview, onLinked }: { overview: CatalogSyncOverview; onLinked: () => void }) {
  const toast = useToast();
  const { catalog } = overview;
  const [choice, setChoice] = useState<"existing" | "new">("existing");
  const [busy, setBusy] = useState<string | null>(null);
  const [sales, setSales] = useState<SaleRow[] | null>(null);
  const [saleId, setSaleId] = useState("");
  const [saleNumber, setSaleNumber] = useState("");
  const [found, setFound] = useState<SaleInspection | null>(null);
  const [usd, setUsd] = useState(false);
  const [form, setForm] = useState({ name: catalog.name, number: catalog.number, date: catalog.saleDate ?? "", time: "19:00" });
  const base = `/api/catalogs/${catalog.id}/bidspirit`;

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  const load = () => run("list", async () => setSales((await api<{ sales: SaleRow[] }>(`${base}/sales`)).sales));
  const inspect = () =>
    run("inspect", async () => {
      setFound(null);
      setFound(await api<SaleInspection>(`${base}/inspect`, { method: "POST", json: saleId ? { saleId } : { saleNumber } }));
    });
  const link = () =>
    run("link", async () => {
      await api(`${base}/link`, { method: "POST", json: { saleId: found!.sale.id, ...(usd ? { declaredCurrency: "USD" } : {}) } });
      toast.success("הקטלוג קושר למכירה");
      onLinked();
    });
  const create = () =>
    run("create", async () => {
      await api(`${base}/create`, { method: "POST", json: form });
      toast.success("המכירה נוצרה וקושרה");
      onLinked();
    });

  return (
    <Panel title="לאיזו מכירה בביטספיריט?" bodyClassName="space-y-4 p-5">
      <div className="flex flex-wrap gap-2">
        <Button variant={choice === "existing" ? "primary" : "secondary"} icon={<Link2 />} onClick={() => setChoice("existing")}>
          מכירה קיימת
        </Button>
        <Button variant={choice === "new" ? "primary" : "secondary"} icon={<Plus />} onClick={() => setChoice("new")}>
          מכירה חדשה
        </Button>
      </div>

      {choice === "existing" ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <Button loading={busy === "list"} onClick={load}>
              הצגת המכירות בחשבון
            </Button>
            {sales && (
              <Field label="מכירה מהרשימה" className="min-w-56 flex-1">
                {(p) => (
                  <Select
                    {...p}
                    value={saleId}
                    onChange={(e) => {
                      setSaleId(e.target.value);
                      setSaleNumber("");
                      setFound(null);
                    }}
                  >
                    <option value="">בחרו מכירה</option>
                    {sales.map((s) => (
                      <option key={s.id} value={s.id} disabled={!!s.linkedCatalog}>
                        {s.number ? `${s.number} · ` : ""}
                        {s.name ?? "ללא שם"} (מזהה {s.id}){s.linkedCatalog ? ` — מקושרת לקטלוג ${s.linkedCatalog.number}` : ""}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="או מזהה מכירה" className="w-40">
              {(p) => <Input {...p} value={saleId} dir="ltr" onChange={(e) => (setSaleId(e.target.value), setSaleNumber(""), setFound(null))} />}
            </Field>
            <Field label="או מספר מכירה" className="w-40">
              {(p) => <Input {...p} value={saleNumber} dir="ltr" onChange={(e) => (setSaleNumber(e.target.value), setSaleId(""), setFound(null))} />}
            </Field>
            <Button loading={busy === "inspect"} disabled={!saleId && !saleNumber} onClick={inspect}>
              בדיקת המכירה
            </Button>
          </div>

          {found && (
            <div className="space-y-2 rounded-lg border border-rule bg-stone-2 p-4 text-[13.5px]" data-testid="sale-inspection">
              <p className="font-semibold">
                {found.sale.name ?? "ללא שם"} · מזהה <span className="num">{found.sale.id}</span>
                {found.sale.number && (
                  <>
                    {" "}
                    · מספר <span className="num">{found.sale.number}</span>
                  </>
                )}
              </p>
              <p className="text-muted">
                <span className="num">{found.lotsCount}</span> פריטים כבר במכירה · מטבע: {found.sale.currency ?? "לא ידוע"} ·{" "}
                {found.sale.published === null ? "לא ידוע אם מפורסמת" : found.sale.published ? "מפורסמת לציבור" : "לא מפורסמת"}
              </p>
              {found.collisions.length > 0 && (
                <div className="rounded-md bg-warn-soft px-3 py-2 text-warn">
                  <p className="font-medium">
                    <span className="num">{found.collisions.length}</span> מספרי לוט תפוסים בפריטים שלא נוצרו מאבות. הם לא יידרסו בלי אישור מפורש לכל אחד.
                  </p>
                  <ul className="mt-1 max-h-32 overflow-y-auto">
                    {found.collisions.map((c) => (
                      <li key={c.lotId}>
                        לוט <span className="num">{c.lotNumber}</span>: באבות "{c.avotTitle}", בביטספיריט "{c.remoteTitle}"
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {found.duplicateNumbers.length > 0 && <p className="text-warn">במכירה יש מספרים כפולים: {found.duplicateNumbers.join(", ")}</p>}
              {found.problems.map((m) => (
                <p key={m} className="text-danger">
                  {m}
                </p>
              ))}
              {!found.sale.currency && <Checkbox label="בדקתי: המכירה בביטספיריט מוגדרת בדולר" checked={usd} onChange={(e) => setUsd(e.target.checked)} />}
              <div>
                <Button variant="primary" loading={busy === "link"} disabled={found.problems.length > 0 || (!found.sale.currency && !usd)} onClick={link}>
                  קישור הקטלוג למכירה הזו
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {overview.createBlockers.length > 0 && (
            <div className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">
              יצירת מכירה מכאן אינה זמינה: {overview.createBlockers.join(". ")}. אפשר ליצור את המכירה בביטספיריט ולבחור "מכירה קיימת".
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="שם המכירה">{(p) => <Input {...p} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
            <Field label="מספר מכירה">{(p) => <Input {...p} dir="ltr" value={form.number} onChange={(e) => setForm({ ...form, number: e.target.value })} />}</Field>
            <Field label="תאריך">{(p) => <Input {...p} type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />}</Field>
            <Field label="שעה">{(p) => <Input {...p} type="time" value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} />}</Field>
          </div>
          <p className="text-[12.5px] text-muted">המטבע: דולר. המכירה נפתחת גלויה (לא מוסתרת), בלי פרסום לפורטל, והסנכרון האוטומטי מופעל.</p>
          <Button variant="primary" loading={busy === "create"} disabled={overview.createBlockers.length > 0 || !form.date || !form.name} onClick={create}>
            יצירה וקישור
          </Button>
        </div>
      )}
    </Panel>
  );
}
