import { cn } from "@/lib/cn";
import type { SaleDto } from "@/server/services/consignor-sale-state";

const day = (d: string) => d.split("-").reverse().join(".");

/** "בקטלוג / לא בקטלוג / לא נמכר / נמכר" - shown on every book of the consignor, in the list and on its page. */
export function SaleLine({ sale, className }: { sale: SaleDto; className?: string }) {
  const c = sale.catalog;
  const where = c ? `${c.house} · קטלוג ${c.number}${c.name && c.name !== String(c.number) ? ` · ${c.name}` : ""}${c.saleDate ? ` · מכירה ${day(c.saleDate)}` : ""} · פריט ${c.lotNumber}` : "";
  const label = { none: "לא בקטלוג", upcoming: "בקטלוג", live: "בקטלוג פעיל", unsold: "לא נמכר", sold: "נמכר" }[sale.kind];
  const tone = { none: "bg-stone text-ink-2", upcoming: "bg-info-soft text-info", live: "bg-warn-soft text-warn", unsold: "bg-accent-soft text-accent-2", sold: "bg-green-soft text-green-2" }[sale.kind];
  return (
    <span className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted", className)} data-testid="portal-sale" data-sale={sale.kind}>
      <span className={cn("inline-flex h-6 items-center rounded-full px-2.5 text-[12px] font-medium", tone)}>{label}</span>
      {where && <span>{where}</span>}
    </span>
  );
}
