import type { ReactNode } from "react";
import { requirePageUser } from "@/server/auth/principal";
import { canUser } from "@/server/auth/permissions";
import { db } from "@/server/db";
import { catalogScope } from "@/server/auth/houses";
import { listSold } from "@/server/services/sales-views";
import { PageBody, PageHeader, Stat } from "@/components/ui/misc";
import { QuickFilter } from "@/components/sales/quick-filter";
import { addMoney, formatUsd } from "@/lib/money";
import { fmt } from "@/i18n";
import { parseEnumList, parseIdList } from "@/lib/search-text";
import { SoldTable, SOLD_STAGES } from "./sold-table";

export const metadata = { title: "נמכרו" };

/** Every lot that sold, across all the sales the user may see: buyer, price, and the three independent states. */
export default async function SoldPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser("sales.view");
  const sp = await searchParams;
  const data = await listSold(user, {
    q: sp.q,
    catalogIds: parseIdList(sp.catalogId),
    houseIds: parseIdList(sp.houseId),
    financials: parseEnumList(sp.financial, ["NONE", "UNPAID", "PARTIAL", "PAID"] as const),
    stages: parseEnumList(sp.stage, SOLD_STAGES),
  });
  const [catalogs, houses] = await Promise.all([
    db.catalog.findMany({ where: { organizationId: user.organizationId, ...catalogScope(user) }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }], take: 200 }),
    db.auctionHouse.findMany({ where: { organizationId: user.organizationId }, select: { id: true, name: true }, orderBy: { sortOrder: "asc" } }),
  ]);
  const s = data.summary;
  const ils = (v: string) => `₪${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const q = (k: string, v: string) => `/sold?${k}=${v}`;
  const Row = ({ title, children, cols }: { title: string; children: ReactNode; cols: string }) => (
    <section className="mb-4">
      <h2 className="mb-1.5 text-[12.5px] font-semibold text-muted">{title}</h2>
      <div className={`grid grid-cols-2 divide-x-reverse divide-rule overflow-hidden rounded-xl border border-rule bg-paper shadow-card ${cols}`}>{children}</div>
    </section>
  );
  return (
    <>
      <PageHeader title="נמכרו" />
      <PageBody>
        <div data-testid="sold-summary">
          <Row title="מכירות" cols="sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="לוטים שנמכרו" value={fmt.num(s.soldLots)} sub={`${fmt.num(s.soldBooks)} ספרים פיזיים${s.legacy ? ` · ${fmt.num(s.legacy)} מכירות ישנות` : ""}`} href="/sold" />
            <Stat label="סכום מכירות (פטיש)" value={formatUsd(s.hammerTotal)} sub={s.unknownPrice ? `${fmt.num(s.unknownPrice)} ללא מחיר ידוע (לא נספרו)` : undefined} />
            <Stat label="עמלת קונה ומס" value={formatUsd(addMoney(s.commissionTotal, s.taxTotal))} sub={`עמלה ${formatUsd(s.commissionTotal)} · מס ${formatUsd(s.taxTotal)}`} />
            <Stat label="סה״כ לחיוב" value={formatUsd(s.chargeTotal)} />
            <Stat label="לקוחות" value={fmt.num(s.customers)} />
          </Row>
          <Row title="תשלומים" cols="sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="שולם" value={formatUsd(s.paidAmount)} tone="green" sub={s.paidIls.orders ? `ששולם בשקלים: ${ils(s.paidIls.amount)} · ${fmt.num(s.paidIls.orders)} חשבונות` : undefined} />
            <Stat label="לוטים ששולמו" value={fmt.num(s.paidLots)} tone="green" href={q("financial", "PAID")} />
            <Stat label="שולמו חלקית" value={fmt.num(s.partialLots)} tone="warn" href={q("financial", "PARTIAL")} />
            <Stat label="ממתינים לתשלום" value={fmt.num(s.unpaidLots)} tone="danger" sub="לוטים" href={q("financial", "UNPAID")} />
            <Stat label="יתרה לגבייה" value={formatUsd(s.outstanding)} tone="danger" href={q("financial", "UNPAID,PARTIAL")} />
          </Row>
          <Row title="משלוח" cols="sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="שולמו, ממתינים לשחרור" value={fmt.num(s.paidToRelease)} tone="warn" sub="לוטים" href={`/sold?financial=PAID&stage=AWAITING_RELEASE`} />
            <Stat label="מוכנים למשלוח" value={fmt.num(s.readyToShip)} tone="accent" sub="שוחררו ועוד לא במשלוח" href={q("stage", "READY")} />
            <Stat label="נארזו" value={fmt.num(s.packed)} href={q("stage", "PACKED")} />
            <Stat label="נשלחו" value={fmt.num(s.shippedLots)} tone="green" href={q("stage", "SHIPPED")} />
            <Stat label="נמסרו" value={fmt.num(s.deliveredLots)} tone="green" href={q("stage", "DELIVERED")} />
          </Row>
        </div>
        <QuickFilter
          path="/sold"
          sp={sp}
          name="financial"
          label="תשלום:"
          options={[
            { label: "הכול", value: null },
            { label: "שולמו", value: "PAID" },
            { label: "לא שולמו", value: "UNPAID,PARTIAL" },
          ]}
        />
        <SoldTable
          rows={data.rows}
          truncated={data.truncated}
          catalogs={catalogs.map((c) => ({ id: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` }))}
          houses={houses}
          perms={{
            release: canUser(user, "pick.release"),
            releaseUnpaid: canUser(user, "pick.release.unpaid"),
            ship: canUser(user, "shipment.prepare"),
            customers: canUser(user, "customer.view"),
            legacy: canUser(user, "sale.legacy"),
          }}
        />
      </PageBody>
    </>
  );
}
