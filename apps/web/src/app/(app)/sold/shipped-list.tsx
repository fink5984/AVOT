import Link from "next/link";
import { EmptyState } from "@/components/ui/misc";
import { ShipmentBadge, METHOD_LABEL } from "@/components/sales/status";
import { ShipmentLabelButton } from "@/components/sales/shipment-label-dialog";
import { fmt } from "@/i18n";

export interface ShippedRow {
  id: string;
  number: number;
  status: string;
  method: string | null;
  trackingNumber: string | null;
  customerId: string;
  customerName: string;
  customerNumber: number;
  lots: number;
  books: number;
  shippedAt: string | null;
}

/** The shipments that left: who, how many, when, how. */
export function ShippedList({ rows, canCustomers }: { rows: ShippedRow[]; canCustomers: boolean }) {
  if (!rows.length) return <EmptyState title="עוד לא יצא אף משלוח" />;
  return (
    <div className="overflow-hidden rounded-xl border border-rule bg-paper shadow-card" data-testid="shipped-list">
      <ul className="divide-y divide-rule">
        {rows.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-x-6 gap-y-1.5 px-4 py-3 text-[13.5px]">
            <div className="min-w-48 flex-1">
              <Link href={`/shipments/${s.id}`} className="font-medium hover:underline">
                משלוח {s.number}
              </Link>
              <span className="mx-1.5 text-muted">·</span>
              {canCustomers ? (
                <Link href={`/customers/${s.customerId}`} className="hover:underline">
                  {s.customerName}
                </Link>
              ) : (
                s.customerName
              )}
              <span className="num ms-2 text-[12px] text-muted">#{s.customerNumber}</span>
            </div>
            <span className="num text-[12.5px] text-muted">
              {s.lots} לוטים · {s.books} ספרים
            </span>
            <span className="text-[12.5px] text-muted">
              {s.method ? METHOD_LABEL[s.method] ?? s.method : ""}
              {s.trackingNumber ? ` · ${s.trackingNumber}` : ""}
            </span>
            <span className="text-[12.5px] text-muted">{s.shippedAt ? fmt.date(s.shippedAt) : ""}</span>
            <ShipmentBadge status={s.status} />
            <ShipmentLabelButton shipmentId={s.id} />
          </li>
        ))}
      </ul>
    </div>
  );
}
