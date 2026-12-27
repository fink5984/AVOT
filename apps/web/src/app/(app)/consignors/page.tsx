import { requirePageUser } from "@/server/auth/principal";
import { can, canUser } from "@/server/auth/permissions";
import { listConsignors } from "@/server/services/consignors";
import { sellerLinks } from "@/server/bidspirit/sellers";
import { consignorFigures } from "@/server/finance/overview";
import { PageBody, PageHeader } from "@/components/ui/misc";
import { fmt } from "@/i18n";
import { formatUsd } from "@/lib/money";
import { addMoney, cmpMoney } from "@/lib/money";
import { consignorAccrued } from "@/server/finance/accounts";
import { ListControls, ListResults, type FilterGroup } from "@/components/list/list-controls";
import { SettlementsSection, TabLinks } from "@/components/finance/settlements-section";
import { ConsignorsAddButton, ConsignorsTable } from "./consignors-client";

export const metadata = { title: "מפקידים" };

type Search = Record<string, string | undefined>;

/** The people and companies that deposit books for sale, and what they are owed. Independent of any catalog or auction house. */
export default async function ConsignorsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageUser("consignor.view");
  const sp = await searchParams;
  const seeSettlements = canUser(user, "settlement.view");
  const seeCommission = canUser(user, "commission.view");
  const tab = seeSettlements && sp.tab === "settlements" ? "settlements" : "consignors";
  const header = (meta: React.ReactNode, actions?: React.ReactNode) => (
    <PageHeader title="מפקידים" meta={meta} actions={actions}>
      {seeSettlements && (
        <TabLinks
          current={tab}
          tabs={[
            { id: "consignors", label: "מפקידים", href: "/consignors" },
            { id: "settlements", label: "התחשבנויות", href: "/consignors?tab=settlements" },
          ]}
        />
      )}
    </PageHeader>
  );

  if (tab === "settlements") {
    return (
      <>
        {header(<span>מה מגיע לכל מפקיד ממכירות שהסתיימו, ומה כבר שולם</span>)}
        <PageBody>
          <SettlementsSection user={user} params={sp} />
        </PageBody>
      </>
    );
  }

  const showArchived = sp.archived === "1";
  const data = await listConsignors(user, { q: sp.q, includeArchived: showArchived, limit: 500 });
  const ids = data.consignors.map((c) => c.id);
  const [sellers, figures] = await Promise.all([sellerLinks(user, ids), consignorFigures(user, ids)]);
  const of = (id: string) => figures.get(id)!;
  const accrued = seeSettlements ? await consignorAccrued(user, ids) : new Map<string, { net: string }>();
  const owed = (id: string) => addMoney(...(of(id).balances ?? []).map((b) => b.amount));
  let shown = data.consignors;
  if (sellers && sp.noseller === "1") shown = shown.filter((c) => sellers[c.id]?.missing);
  if (seeCommission && sp.missing === "1") shown = shown.filter((c) => (of(c.id).missing ?? 0) > 0);
  if (seeCommission && sp.custom === "1") shown = shown.filter((c) => (of(c.id).custom ?? 0) > 0);
  if (seeCommission && sp.nodefault === "1") shown = shown.filter((c) => of(c.id).defaultRate === null);
  if (seeSettlements && sp.owed === "1") shown = shown.filter((c) => cmpMoney(owed(c.id), "0.00") > 0);
  const sorters: Record<string, (a: string, b: string) => number> = {
    items: (a, b) => of(b).items - of(a).items,
    stock: (a, b) => of(b).inStock - of(a).inStock,
    ...(seeCommission ? { missing: (a: string, b: string) => (of(b).missing ?? 0) - (of(a).missing ?? 0) } : {}),
    ...(seeSettlements ? { balance: (a: string, b: string) => cmpMoney(owed(b), owed(a)) } : {}),
  };
  const sorter = sp.sort ? sorters[sp.sort] : undefined;
  if (sorter) shown = [...shown].sort((a, b) => sorter(a.id, b.id));

  const all = [...figures.values()];
  const metrics: [string, React.ReactNode][] = [
    ["פריטים", fmt.num(all.reduce((a, f) => a + f.items, 0))],
    ["במלאי", fmt.num(all.reduce((a, f) => a + f.inStock, 0))],
    ["נמכרו", fmt.num(all.reduce((a, f) => a + f.sold, 0))],
    ...(seeCommission ? ([["ללא עמלה", fmt.num(all.reduce((a, f) => a + (f.missing ?? 0), 0))]] as [string, React.ReactNode][]) : []),
    ...(seeSettlements ? ([["צבור, טרם הותחשב", <bdi dir="ltr" key="a">{formatUsd(addMoney(...[...accrued.values()].map((a) => a.net)))}</bdi>]] as [string, React.ReactNode][]) : []),
    ...(seeSettlements ? ([["יתרה לתשלום", <bdi dir="ltr" key="b">{formatUsd(addMoney(...all.flatMap((f) => (f.balances ?? []).map((b) => b.amount))))}</bdi>]] as [string, React.ReactNode][]) : []),
  ];
  const groups: FilterGroup[] = [
    { kind: "flag", key: "archived", label: "כולל מפקידים בארכיון", section: "מפקידים" },
    ...(sellers ? [{ kind: "flag" as const, key: "noseller", label: "רק בלי מוכר בביטספיריט", section: "מפקידים" }] : []),
    ...(seeCommission
      ? [
          { kind: "flag" as const, key: "missing", label: "עם פריטים ללא עמלה", section: "כספים" },
          { kind: "flag" as const, key: "custom", label: "עם עמלות חריגות", section: "כספים" },
          { kind: "flag" as const, key: "nodefault", label: "בלי עמלת ברירת מחדל", section: "כספים" },
        ]
      : []),
    ...(seeSettlements ? [{ kind: "flag" as const, key: "owed", label: "עם יתרה לתשלום", section: "כספים" }] : []),
  ];

  return (
    <>
      {header(
        <span>
          <span className="num">{fmt.num(data.total)}</span> {sp.q ? "תוצאות" : "מפקידים"} · כל ספר חדש משויך למפקיד
        </span>,
        can(user.role, "consignor.create") ? <ConsignorsAddButton /> : undefined,
      )}
      <PageBody>
        <ListControls
          className="mb-3"
          placeholder="חיפוש לפי שם, טלפון או דוא״ל"
          searchLabel="חיפוש מפקידים"
          groups={groups}
          sort={{
            defaultValue: "name",
            options: [
              { value: "name", label: "לפי שם" },
              { value: "items", label: "הכי הרבה פריטים" },
              { value: "stock", label: "הכי הרבה במלאי" },
              ...(seeCommission ? [{ value: "missing", label: "חסרי עמלה תחילה" }] : []),
              ...(seeSettlements ? [{ value: "balance", label: "יתרה לתשלום" }] : []),
            ],
          }}
        />
        <dl className="card mb-3 flex flex-wrap gap-x-8 gap-y-2 px-4 py-2.5" data-testid="consignor-metrics">
          {metrics.map(([label, value]) => (
            <div key={label} className="flex items-baseline gap-2">
              <dt className="text-[12.5px] text-muted">{label}</dt>
              <dd className="num text-[16px] font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        <ListResults>
          <ConsignorsTable consignors={shown} canManage={can(user.role, "consignor.manage")} searching={!!sp.q} sellers={sellers} figures={Object.fromEntries(figures)} />
        </ListResults>
      </PageBody>
    </>
  );
}
