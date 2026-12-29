import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { requirePageUser } from "@/server/auth/principal";
import { canUser } from "@/server/auth/permissions";
import { db } from "@/server/db";
import { catalogScope } from "@/server/auth/houses";
import { listSold } from "@/server/services/sales-views";
import { listShippedShipments, shippingOverview } from "@/server/services/shipments";
import { PageBody, PageHeader } from "@/components/ui/misc";
import { QuickFilter, type QuickOption } from "@/components/sales/quick-filter";
import { CatalogSelect } from "@/components/sales/catalog-select";
import { ListControls, ListResults } from "@/components/list/list-controls";
import { cmpMoney, formatUsd, subMoney } from "@/lib/money";
import { fmt } from "@/i18n";
import { parseEnumList, parseIdList } from "@/lib/search-text";
import { DESTINATIONS, destinationOfAddresses } from "@/lib/destination";
import { ShipmentsClient } from "../shipments/shipments-client";
import { SoldTable } from "./sold-table";
import { SOLD_STAGES } from "@/lib/sold-stages";
import { ShippedList } from "./shipped-list";
import { PickReportButton } from "./pick-report";

export const metadata = { title: "נמכרו ומשלוחים" };

const VIEWS = ["all", "unpaid", "paid", "toship", "shipped"] as const;
type View = (typeof VIEWS)[number];

/**
 * One list for everything that sold, from the hammer to the parcel: choose a catalog and where the lot stands -
 * all, waiting for payment, paid, waiting to ship, shipped. Money views are lots; shipping views are by customer.
 * Warehouse staff (no money) see the two shipping views only.
 */
export default async function SoldPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser();
  const seeMoney = canUser(user, "sales.view");
  const canShip = canUser(user, "shipment.prepare");
  if (!seeMoney && !canShip) redirect("/?denied=1");
  const sp = await searchParams;
  const allowed: readonly View[] = seeMoney ? VIEWS : ["toship", "shipped"];
  const view: View = (allowed as readonly string[]).includes(sp.view ?? "") ? (sp.view as View) : seeMoney ? "all" : "toship";
  const catalogIds = parseIdList(sp.catalogId);
  const catalogs = await db.catalog.findMany({ where: { organizationId: user.organizationId, ...catalogScope(user) }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }], take: 200 });
  const catalogOptions = catalogs.map((c) => ({ id: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` }));

  const chips: QuickOption[] = [
    ...(seeMoney
      ? [
          { label: "הכול", value: null },
          { label: "ממתין לתשלום", value: "unpaid" },
          { label: "שולם", value: "paid" },
        ]
      : []),
    { label: "ממתין למשלוח", value: "toship" },
    { label: "נשלח", value: "shipped" },
  ];
  const spForChips = { ...sp, view: (allowed as readonly string[]).includes(sp.view ?? "") ? sp.view : undefined };

  let line = "";
  let body: ReactNode;
  if (view === "toship") {
    const destinations = parseEnumList(sp.dest, DESTINATIONS);
    const [data, recentAll] = await Promise.all([
      shippingOverview(user, { q: sp.q, catalogIds, stages: parseEnumList(sp.stage, ["AWAITING_PICK", "PICKED", "PACKED"] as const), onlyPartial: sp.partial === "1", onlyReady: sp.ready === "1", destinations }),
      // with a destination chosen the shipments in preparation are narrowed by the same rule, so a wider slice is read first
      db.shipment.findMany({ where: { organizationId: user.organizationId, status: { in: ["DRAFT", "PACKED"] } }, orderBy: { createdAt: "desc" }, take: destinations.length ? 300 : 30, include: { customer: { select: { id: true, name: true, addresses: true } }, items: { where: { isActive: true }, select: { purchaseId: true } } } }),
    ]);
    const recent = (destinations.length ? recentAll.filter((s) => (destinations as string[]).includes(destinationOfAddresses(s.customer.addresses).destination)) : recentAll).slice(0, 30);
    line = `${fmt.num(data.totals.waitingLots)} לוטים מחכים למשלוח · ${fmt.num(data.totals.customersOpen)} לקוחות${seeMoney && data.totals.customersBlockedByPayment ? ` · ${fmt.num(data.totals.customersBlockedByPayment)} מחכים לתשלום` : ""}`;
    body = (
      <ShipmentsClient
        rows={data.rows}
        open={recent.map((s) => ({ id: s.id, number: s.number, status: s.status, customer: s.customer.name, abroadTo: destinationOfAddresses(s.customer.addresses).destination === "ABROAD" ? destinationOfAddresses(s.customer.addresses).country : null, lots: new Set(s.items.map((i) => i.purchaseId)).size, books: s.items.length }))}
        canCustomers={canUser(user, "customer.view")}
        canMoney={seeMoney}
      />
    );
  } else if (view === "shipped") {
    const rows = await listShippedShipments(user, { catalogIds, q: sp.q });
    line = `${fmt.num(rows.length)} משלוחים שיצאו`;
    body = (
      <>
        <ListControls className="mb-4" placeholder="חיפוש לקוח או מספר מעקב" searchLabel="חיפוש" />
        <ListResults>
          <ShippedList rows={rows} canCustomers={canUser(user, "customer.view")} />
        </ListResults>
      </>
    );
  } else {
    const financials = parseEnumList(sp.financial, ["NONE", "UNPAID", "PARTIAL", "PAID"] as const);
    const data = await listSold(user, {
      q: sp.q,
      catalogIds,
      houseIds: parseIdList(sp.houseId),
      financials: financials.length ? financials : view === "unpaid" ? ["UNPAID", "PARTIAL"] : view === "paid" ? ["PAID"] : [],
      stages: parseEnumList(sp.stage, SOLD_STAGES),
    });
    const s = data.summary;
    const left = cmpMoney(s.chargeTotal, s.paidAmount) > 0 ? subMoney(s.chargeTotal, s.paidAmount) : "0.00";
    line = `${fmt.num(s.soldLots)} לוטים · פטיש ${formatUsd(s.hammerTotal)} · נגבו ${formatUsd(s.paidAmount)}${view !== "paid" ? ` · יתרה לגבייה ${formatUsd(view === "unpaid" ? s.outstanding : left)}` : ""}`;
    body = (
      <SoldTable
        rows={data.rows}
        truncated={data.truncated}
        perms={{
          release: canUser(user, "pick.release"),
          fulfil: canUser(user, "pick.fulfil"),
          releaseUnpaid: canUser(user, "pick.release.unpaid"),
          ship: canUser(user, "shipment.prepare"),
          customers: canUser(user, "customer.view"),
          legacy: canUser(user, "sale.legacy"),
        }}
      />
    );
  }

  return (
    <>
      <PageHeader title="נמכרו ומשלוחים" meta={<span data-testid="sold-line">{line}</span>} />
      <PageBody>
        <div className="mb-3 flex flex-wrap items-center gap-3" data-testid="sold-filters">
          <CatalogSelect catalogs={catalogOptions} />
          <QuickFilter path="/sold" sp={spForChips} name="view" options={chips} className="mb-0" />
          {canUser(user, "warehouse.view") && (
            <PickReportButton catalogIds={catalogIds} />
          )}
        </div>
        {body}
      </PageBody>
    </>
  );
}
