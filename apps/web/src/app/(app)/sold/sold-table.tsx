"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PackageCheck, Send } from "lucide-react";
import type { SoldRow } from "@/server/services/sales-views";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ListControls, ListResults, type FilterGroup } from "@/components/list/list-controls";
import { EmptyState } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { Badge } from "@/components/ui/badge";
import { ProgressTags } from "@/components/sales/progress-tags";
import { NewShipmentLabelButton, ShipmentLabelButton } from "@/components/sales/shipment-label-dialog";
import { FulfilDialog } from "@/components/sales/fulfil-dialog";
import { PrepareShipmentDialog } from "@/components/sales/prepare-shipment-dialog";
import { api, errorMessage } from "@/lib/api";
import { formatUsd } from "@/lib/money";
import { fmt } from "@/i18n";
import { AttachBuyerDialog } from "@/components/sales/legacy-sale-dialog";

/** the catalog number of every book of the sale, each a link to the book's own page (its certificate) */
function BookNumbers({ r, className }: { r: SoldRow; className?: string }) {
  return (
    <div className={className}>
      {r.books.length > 1 && <span className="text-muted">{r.books.length} ספרים · </span>}
      {r.books.map((b, i) => (
        <span key={b.itemId}>
          {i > 0 && " · "}
          <Link href={`/inventory/${b.itemId}`} title={`תעודת הספר: ${b.title}`} className="num font-mono font-medium text-ink-2 underline-offset-2 hover:underline">
            {b.inventoryNumber}
          </Link>
        </span>
      ))}
    </div>
  );
}

const itemHref = (r: SoldRow) => (r.lotId ? `/lots/${r.lotId}` : `/inventory/${r.itemId}`);

/** every value the "stage" filter accepts (the page validates the address against it) */
export const SOLD_STAGES = ["OPEN", "DONE", "READY", "AWAITING_RELEASE", "AWAITING_PICK", "PICKED", "PACKED", "SHIPPED", "DELIVERED"] as const;

const STAGES = [
  ["AWAITING_RELEASE", "ממתין לשחרור לליקוט"],
  ["AWAITING_PICK", "ממתין לליקוט"],
  ["PICKED", "לוקט"],
  ["PACKED", "נארז"],
  ["SHIPPED", "נשלח"],
  ["DELIVERED", "נמסר"],
] as const;

export function SoldTable({
  rows,
  truncated,
  perms,
}: {
  rows: SoldRow[];
  truncated: boolean;
  perms: { release: boolean; fulfil?: boolean; releaseUnpaid: boolean; ship: boolean; customers: boolean; legacy: boolean };
}) {
  const router = useRouter();
  const toast = useToast();
  const [prep, setPrep] = useState<SoldRow | null>(null);
  const [attach, setAttach] = useState<SoldRow | null>(null);
  async function release(r: SoldRow) {
    try {
      await api(`/api/purchases/${r.purchaseId}/release`, { method: "POST" });
      toast.success(r.legacy ? "הספר שוחרר לליקוט" : `פריט ${r.lotNumber} שוחרר לליקוט`);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const [fulfil, setFulfil] = useState<SoldRow | null>(null);
  const [busy, setBusy] = useState(false);
  async function advance(r: SoldRow) {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/api/purchases/${r.purchaseId}/fulfil`, { method: "POST" });
      toast.success(r.stage === "AWAITING_PICK" ? "סומן כלוקט" : "סומן כנארז");
      setFulfil(null);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  /** the shipping tag opens the same preparation as the customer's page: only for a lot that has a buyer, is not sent and is in no shipment */
  const canLabel = (r: SoldRow) => perms.ship && !!r.customerId && !r.shipmentId && r.stage !== "SHIPPED" && r.stage !== "DELIVERED";
  const canPrepare = (r: SoldRow) => perms.ship && !!r.customerId && !r.shipmentId && r.stage !== "SHIPPED" && r.stage !== "DELIVERED";

  const groups: FilterGroup[] = [
    {
      kind: "multi",
      key: "stage",
      label: "ליקוט ומשלוח",
      section: "ליקוט ומשלוח",
      options: [
        { value: "OPEN", label: "בטיפול (טרם נשלח)" },
        { value: "DONE", label: "הטיפול הסתיים (נשלח / נמסר)" },
        { value: "READY", label: "מוכן למשלוח (משוחרר, טרם במשלוח)" },
        ...STAGES.map(([value, label]) => ({ value, label })),
      ],
    },
  ];

  return (
    <>
      <ListControls
        className="mb-4"
        placeholder="חיפוש: שם ספר, מספר לוט, מספר מלאי, לקוח, קטלוג"
        searchLabel="חיפוש"
        groups={groups}
      />
      <ListResults>

      {rows.length === 0 ? (
        <EmptyState title="אין לוטים שנמכרו">לוטים יופיעו כאן אחרי ייבוא תוצאות מכירה (מדף הקטלוג) או רישום מכירה ידני.</EmptyState>
      ) : (
        <div className="overflow-hidden rounded-xl border border-rule bg-paper shadow-card">
          {/* phones: a card per lot */}
          <ul className="divide-y divide-rule md:hidden">
            {rows.map((r) => (
              <li key={r.purchaseId} className="flex gap-3 px-3 py-3">
                <span className="block size-16 shrink-0 overflow-hidden rounded-md bg-stone ring-1 ring-rule">{r.thumbAssetId && <img src={`/api/assets/${r.thumbAssetId}/thumb`} alt="" loading="lazy" className="size-full object-cover" />}</span>
                <div className="min-w-0 flex-1 text-[13px]">
                  <Link href={itemHref(r)} className="block text-[14.5px] font-medium leading-snug">
                    {r.lotNumber !== null && <span className="num me-1.5 rounded bg-stone px-1.5 text-[13px] font-semibold">{r.lotNumber}</span>}
                    {r.title}
                  </Link>
                  <BookNumbers r={r} className="mt-0.5 text-[12.5px]" />
                  <div className="mt-0.5 text-muted">{r.legacy ? `מכירה ישנה · ${r.inventoryNumber ?? ""}` : `${r.house}, קטלוג ${r.catalogNumber}`}</div>
                  {r.location && <div className="text-[12px] text-muted">{r.location}</div>}
                  <div className="mt-0.5">
                    {r.customerId ? perms.customers ? <Link href={`/customers/${r.customerId}`} className="font-medium text-ink-2 underline-offset-2 hover:underline">{r.customerName}</Link> : r.customerName : <span className="text-muted">לקוח לא ידוע</span>} · {r.hammerPrice === null ? <span className="text-muted">מחיר לא ידוע</span> : <span className="num font-semibold">{formatUsd(r.hammerPrice)}</span>}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {r.legacy && <Badge tone="neutral" dot={false}>מכירה ישנה</Badge>}
                    <ProgressTags financial={r.financial} released={r.released} stage={r.stage} legacy={r.legacy} releasedUnpaid={r.releasedUnpaid} onAdvance={perms.fulfil ? () => setFulfil(r) : undefined} onShip={canPrepare(r) ? () => setPrep(r) : undefined} />
                    {r.paidIls && <span className="num text-[11.5px] text-muted">שולם ₪{Number(r.paidIls).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>}
                  </div>
                  {r.shipmentNumber && r.shipmentId && (
                    <div className="mt-1.5 flex items-center gap-2">
                      <Link href={`/shipments/${r.shipmentId}`} className="text-[12px] text-ink-2 hover:underline">
                        משלוח {r.shipmentNumber}
                      </Link>
                      <ShipmentLabelButton shipmentId={r.shipmentId} />
                    </div>
                  )}
                  {canLabel(r) && <NewShipmentLabelButton customerId={r.customerId!} purchaseId={r.purchaseId} />}
                  <RowActions r={r} perms={perms} onRelease={release} onPrepare={setPrep} onAttach={setAttach} />
                </div>
              </li>
            ))}
          </ul>
          <table className="hidden w-full text-[13.5px] md:table">
            <thead>
              <tr className="border-b border-rule bg-stone-2/60 text-[12.5px] text-muted">
                <th className="w-24 px-3 py-3 text-start font-medium">לוט</th>
                <th className="px-3 py-3 text-start font-medium">ספר</th>
                <th className="px-3 py-3 text-start font-medium">קטלוג</th>
                <th className="px-3 py-3 text-start font-medium">קונה</th>
                <th className="px-3 py-3 text-start font-medium">פתיחה / מכירה</th>
                <th className="px-3 py-3 text-start font-medium">מצב</th>
                <th className="w-40 px-3 py-3" aria-label="פעולות" />
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {rows.map((r) => (
                <tr key={r.purchaseId} className="align-top hover:bg-stone-2/40">
                  <td className="px-3 py-3">
                    <div className="flex items-center gap-2">
                      <span className="block size-10 shrink-0 overflow-hidden rounded bg-stone ring-1 ring-rule">{r.thumbAssetId && <img src={`/api/assets/${r.thumbAssetId}/thumb`} alt="" loading="lazy" className="size-full object-cover" />}</span>
                      <Link href={itemHref(r)} className="num font-semibold underline-offset-2 hover:underline">
                        {r.lotNumber ?? "פתיחה"}
                      </Link>
                    </div>
                  </td>
                  <td className="max-w-72 px-3 py-3">
                    <div className="font-medium leading-snug">{r.title}</div>
                    <BookNumbers r={r} className="text-[12px]" />
                    {r.location && <div className="text-[12px] text-muted">{r.location}</div>}
                    {r.afterAuction && <Badge tone="info" className="mt-1">נמכר לאחר המכרז</Badge>}
                    {r.legacy && <Badge tone="neutral" dot={false} className="mt-1">מכירה ישנה</Badge>}
                  </td>
                  <td className="px-3 py-3 text-[12.5px]">
                    {r.catalogId ? (
                      <>
                        <Link href={`/catalogs/${r.catalogId}`} className="hover:underline">
                          {r.house}, {r.catalogNumber}
                        </Link>
                        <div className="text-muted">{fmt.date(r.saleDate)}</div>
                      </>
                    ) : (
                      <span className="text-muted">ללא קטלוג</span>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {r.customerId ? (
                      <>
                        {perms.customers ? <Link href={`/customers/${r.customerId}`} className="font-medium hover:underline">{r.customerName}</Link> : r.customerName}
                        <div className="num text-[11.5px] text-muted">לקוח {r.customerNumber}</div>
                      </>
                    ) : (
                      <span className="text-muted">לא ידוע</span>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    <div className="num text-muted">{formatUsd(r.startingPrice, "פתיחה: לא הוגדר")}</div>
                    {r.hammerPrice === null ? <div className="text-[13px] text-muted">מחיר לא ידוע</div> : <div className="num text-[15px] font-semibold">{formatUsd(r.hammerPrice)}</div>}
                  </td>
                  <td className="px-3 py-3">
                    <ProgressTags financial={r.financial} released={r.released} stage={r.stage} legacy={r.legacy} releasedUnpaid={r.releasedUnpaid} onAdvance={perms.fulfil ? () => setFulfil(r) : undefined} onShip={canPrepare(r) ? () => setPrep(r) : undefined} />
                    {r.paidIls && <div className="num mt-1 text-[11.5px] text-muted">שולם ₪{Number(r.paidIls).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>}
                    {r.shipmentNumber && (
                      <div className="mt-1 flex items-center gap-2">
                        <Link href={`/shipments/${r.shipmentId}`} className="text-[12px] text-ink-2 hover:underline">
                          משלוח {r.shipmentNumber}
                        </Link>
                        {r.shipmentId && <ShipmentLabelButton shipmentId={r.shipmentId} />}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {canLabel(r) && <NewShipmentLabelButton customerId={r.customerId!} purchaseId={r.purchaseId} />}
                    <RowActions r={r} perms={perms} onRelease={release} onPrepare={setPrep} onAttach={setAttach} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </ListResults>
      {truncated && <p className="mt-3 text-[12.5px] text-muted">מוצגות 1,000 השורות הראשונות. יש לצמצם את הסינון.</p>}
      {fulfil && fulfil.customerId && <FulfilDialog onClose={() => setFulfil(null)} customerId={fulfil.customerId} customerName={fulfil.customerName ?? ""} focusPurchaseId={fulfil.purchaseId} step={fulfil.stage === "AWAITING_PICK" ? "pick" : "pack"} />}
      {fulfil && !fulfil.customerId && (
        <Dialog
          open
          onClose={() => setFulfil(null)}
          title={fulfil.stage === "AWAITING_PICK" ? "אישור ליקוט" : "אישור אריזה"}
          footer={
            <>
              <Button onClick={() => setFulfil(null)}>ביטול</Button>
              <Button variant="primary" loading={busy} onClick={() => void advance(fulfil)}>
                {fulfil.stage === "AWAITING_PICK" ? "אישור - הספרים לוקטו" : "אישור - הספרים נארזו"}
              </Button>
            </>
          }
        >
          <p className="mb-2 text-[13.5px]">
            {fulfil.stage === "AWAITING_PICK" ? "הספרים יסומנו כלוקטו ויורדו מהמדף." : "הספרים יסומנו כנארזים."}
            {fulfil.lotNumber !== null && <> לוט {fulfil.lotNumber}.</>}
          </p>
          <ul className="divide-y divide-rule rounded-lg ring-1 ring-rule">
            {fulfil.books.map((b) => (
              <li key={b.itemId} className="px-3 py-2 text-[13px]">
                <span className="num font-mono font-medium">{b.inventoryNumber}</span> {b.title}
                {b.location && <div className="text-[12px] text-muted">{b.location}</div>}
              </li>
            ))}
          </ul>
        </Dialog>
      )}
      {prep && prep.customerId && <PrepareShipmentDialog open onClose={() => setPrep(null)} customerId={prep.customerId} customerName={prep.customerName ?? ""} focusPurchaseId={prep.purchaseId} />}
      {attach && <AttachBuyerDialog open onClose={() => setAttach(null)} purchaseId={attach.purchaseId} />}
    </>
  );
}

function RowActions({ r, perms, onRelease, onPrepare, onAttach }: { r: SoldRow; perms: { release: boolean; ship: boolean; legacy?: boolean }; onRelease: (r: SoldRow) => void; onPrepare: (r: SoldRow) => void; onAttach: (r: SoldRow) => void }) {
  const gone = r.stage === "SHIPPED" || r.stage === "DELIVERED";
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 md:mt-0">
      {perms.release && !r.released && !gone && (
        <Button size="sm" icon={<Send />} onClick={() => onRelease(r)}>
          שחרור לליקוט
        </Button>
      )}
      {r.legacy && !r.customerId && perms.legacy && !gone && (
        <Button size="sm" onClick={() => onAttach(r)}>
          שיוך לקוח
        </Button>
      )}
      {perms.ship && !gone && !r.shipmentId && r.customerId && r.released && (r.legacy || r.financial === "PAID") && (
        <Button size="sm" variant="primary" icon={<PackageCheck />} onClick={() => onPrepare(r)}>
          הכנה למשלוח
        </Button>
      )}
    </div>
  );
}
