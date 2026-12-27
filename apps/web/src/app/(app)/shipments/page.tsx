import type { ReactNode } from "react";
import { requirePageUser } from "@/server/auth/principal";
import { canUser } from "@/server/auth/permissions";
import { db } from "@/server/db";
import { catalogScope } from "@/server/auth/houses";
import { shippingOverview } from "@/server/services/shipments";
import { PageBody, PageHeader, Stat } from "@/components/ui/misc";
import { QuickFilter } from "@/components/sales/quick-filter";
import { fmt } from "@/i18n";
import { parseEnumList, parseIdList } from "@/lib/search-text";
import { ShipmentsClient } from "./shipments-client";

export const metadata = { title: "משלוחים" };

/** Shipping is managed per customer: customers, lots, physical books and shipments are counted apart. */
export default async function ShipmentsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser("shipment.prepare");
  const sp = await searchParams;
  const data = await shippingOverview(user, {
    q: sp.q,
    houseIds: parseIdList(sp.houseId),
    catalogIds: parseIdList(sp.catalogId),
    financials: canUser(user, "sales.view") ? parseEnumList(sp.financial, ["UNPAID", "PARTIAL", "PAID"] as const) : [],
    stages: parseEnumList(sp.stage, ["AWAITING_PICK", "PICKED", "PACKED"] as const),
    onlyPartial: sp.partial === "1",
    onlyReady: sp.ready === "1",
  });
  const [catalogs, houses, recent] = await Promise.all([
    db.catalog.findMany({ where: { organizationId: user.organizationId, ...catalogScope(user) }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: [{ saleDate: "desc" }], take: 200 }),
    db.auctionHouse.findMany({ where: { organizationId: user.organizationId }, select: { id: true, name: true }, orderBy: { sortOrder: "asc" } }),
    db.shipment.findMany({ where: { organizationId: user.organizationId, status: { in: ["DRAFT", "PACKED"] } }, orderBy: { createdAt: "desc" }, take: 30, include: { customer: { select: { id: true, name: true } }, items: { where: { isActive: true }, select: { purchaseId: true } } } }),
  ]);
  const t = data.totals;
  const money = canUser(user, "sales.view");
  const Row = ({ title, children, cols }: { title: string; children: ReactNode; cols: string }) => (
    <section className="mb-4">
      <h2 className="mb-1.5 text-[12.5px] font-semibold text-muted">{title}</h2>
      <div className={`grid grid-cols-2 divide-x-reverse divide-rule overflow-hidden rounded-xl border border-rule bg-paper shadow-card ${cols}`}>{children}</div>
    </section>
  );
  return (
    <>
      <PageHeader title="משלוחים" />
      <PageBody>
        <div data-testid="shipping-summary">
          <Row title="ממתינים למשלוח" cols="sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="לוטים ממתינים" value={fmt.num(t.waitingLots)} sub={`${fmt.num(t.waitingBooks)} ספרים פיזיים · ${fmt.num(t.customersOpen)} לקוחות`} />
            {money && <Stat label="ממתינים לתשלום" value={fmt.num(t.awaitingPaymentLots)} tone="danger" sub={`לוטים · ${fmt.num(t.customersBlockedByPayment)} לקוחות`} href="/shipments?financial=UNPAID,PARTIAL" />}
            {money && <Stat label="שולמו" value={fmt.num(t.paidWaitingLots)} tone="green" sub="לוטים שעוד לא נשלחו" href="/shipments?financial=PAID" />}
            <Stat label="מוכנים למשלוח" value={fmt.num(t.readyLots)} tone="accent" sub={`לוטים · ${fmt.num(t.readyBooks)} ספרים`} href="/shipments?ready=1" />
            <Stat label="נארזו" value={fmt.num(t.packedBooks)} sub="ספרים" href="/shipments?stage=PACKED" />
          </Row>
          <Row title="משלוחים" cols="sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="בהכנה" value={fmt.num(t.inPrepShipments)} tone="warn" sub="משלוחים" />
            <Stat label="נשלחו" value={fmt.num(t.shippedShipments)} tone="green" sub={`משלוחים · ${fmt.num(t.shippedLots)} לוטים`} />
            <Stat label="נמסרו" value={fmt.num(t.deliveredShipments)} tone="green" sub={`משלוחים · ${fmt.num(t.deliveredLots)} לוטים`} />
            <Stat label="משלוחים חלקיים" value={fmt.num(t.partialShipments)} href="/shipments?partial=1" />
          </Row>
        </div>
        {money && (
          <QuickFilter
            path="/shipments"
            sp={sp}
            name="financial"
            label="תשלום:"
            options={[
              { label: "הכול", value: null },
              { label: "שולמו", value: "PAID" },
              { label: "לא שולמו", value: "UNPAID,PARTIAL" },
            ]}
          />
        )}
        <ShipmentsClient
          rows={data.rows}
          open={recent.map((s) => ({ id: s.id, number: s.number, status: s.status, customer: s.customer.name, lots: new Set(s.items.map((i) => i.purchaseId)).size, books: s.items.length }))}
          catalogs={catalogs.map((c) => ({ id: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` }))}
          houses={houses}
          canCustomers={canUser(user, "customer.view")}
          canMoney={canUser(user, "sales.view")}
        />
      </PageBody>
    </>
  );
}
