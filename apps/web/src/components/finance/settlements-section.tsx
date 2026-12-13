import "server-only";
import Link from "next/link";
import { db } from "@/server/db";
import { canUser } from "@/server/auth/permissions";
import type { UserPrincipal } from "@/server/auth/principal";
import { listSettlements, salesAwaitingSettlement, settlementFilterSchema } from "@/server/finance/settlements";
import { listHouses } from "@/server/services/houses";
import { ListControls, ListResults, type FilterGroup } from "@/components/list/list-controls";
import { SettlementsView } from "./settlements-view";

/** The settlements tab, for everybody (consignors page) or for one consignor (their card): the same filters and screen. */
export async function SettlementsSection({ user, params, consignorId }: { user: UserPrincipal; params: Record<string, string | undefined>; consignorId?: string }) {
  const filter = settlementFilterSchema.safeParse(
    Object.fromEntries(
      Object.entries({ q: params.q, consignorId: consignorId ?? params.consignor, catalogId: params.catalog, houseId: params.house, currency: params.currency, status: params.status, payment: params.payment, from: params.saleFrom, to: params.saleTo }).filter(([, v]) => v),
    ),
  );
  // a filter that makes no sense filters nothing - but a consignor's card never shows anybody else's
  const f = filter.success ? filter.data : consignorId ? { consignorId } : {};
  const [data, awaiting, houses, catalogs, consignors] = await Promise.all([
    listSettlements(user, f),
    canUser(user, "settlement.approve") ? salesAwaitingSettlement(user) : Promise.resolve([]),
    listHouses(user),
    db.catalog.findMany({ where: { organizationId: user.organizationId, ...(user.houseIds ? { auctionHouseId: { in: user.houseIds } } : {}), saleFinishedAt: { not: null } }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: { saleFinishedAt: "desc" }, take: 200 }),
    consignorId ? Promise.resolve([]) : db.consignor.findMany({ where: { organizationId: user.organizationId }, select: { id: true, name: true }, orderBy: { name: "asc" }, take: 2000 }),
  ]);
  const groups: FilterGroup[] = [
    ...(consignorId ? [] : ([{ kind: "multi", key: "consignor", label: "מפקיד", section: "התחשבנות", searchable: true, options: consignors.map((c) => ({ value: c.id, label: c.name })) }] satisfies FilterGroup[]).map((g) => ({ ...g, kind: "choice" as const }))),
    { kind: "choice", key: "catalog", label: "מכירה", section: "התחשבנות", options: catalogs.map((c) => ({ value: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` })) },
    ...(houses.length > 1 ? ([{ kind: "choice", key: "house", label: "בית מכירות", section: "התחשבנות", options: houses.map((h) => ({ value: h.id, label: h.name })) }] satisfies FilterGroup[]) : []),
    { kind: "range", key: "sale", label: "תאריך המכירה", section: "התחשבנות", type: "date" },
    { kind: "choice", key: "currency", label: "מטבע", section: "מצב", options: [{ value: "USD", label: "USD" }] },
    { kind: "choice", key: "status", label: "מצב ההתחשבנות", section: "מצב", options: [{ value: "DRAFT", label: "טיוטה" }, { value: "APPROVED", label: "מאושרת" }, { value: "CANCELLED", label: "מבוטלת" }] },
    { kind: "choice", key: "payment", label: "מצב תשלום", section: "מצב", options: [{ value: "UNPAID", label: "טרם שולם" }, { value: "PARTIAL", label: "שולם חלקית" }, { value: "PAID", label: "שולם במלואו" }] },
  ];
  return (
    <div className="space-y-3">
      <ListControls placeholder="חיפוש: מפקיד, מכירה, בית מכירות" searchLabel="חיפוש בהתחשבנויות" groups={groups} resetKeys={[]} />
      <ListResults>
        <SettlementsView
          settlements={data.settlements}
          totals={data.totals}
          awaiting={awaiting}
          consignorId={consignorId}
          showConsignor={!consignorId}
          perms={{ approve: canUser(user, "settlement.approve"), pay: canUser(user, "settlement.pay"), report: canUser(user, "settlement.report"), correct: canUser(user, "finance.correct"), commission: canUser(user, "commission.edit") }}
        />
      </ListResults>
    </div>
  );
}

export function TabLinks({ tabs, current }: { tabs: { id: string; label: string; href: string }[]; current: string }) {
  return (
    <nav aria-label="לשוניות" className="mt-4 flex gap-1 overflow-x-auto border-b border-rule">
      {tabs.map((t) => (
        <Link key={t.id} href={t.href} aria-current={current === t.id ? "page" : undefined} className={`-mb-px whitespace-nowrap border-b-2 px-3 pb-2 text-[13.5px] ${current === t.id ? "border-ink font-semibold text-ink" : "border-transparent text-muted hover:text-ink"}`}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
