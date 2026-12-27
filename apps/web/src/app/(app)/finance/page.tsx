import type { ReactNode } from "react";
import Link from "next/link";
import { requirePageUser } from "@/server/auth/principal";
import { db } from "@/server/db";
import { catalogScope } from "@/server/auth/houses";
import { accountsOverview } from "@/server/finance/accounts";
import { PageBody, PageHeader, Stat, EmptyState } from "@/components/ui/misc";
import { ListControls, ListResults, type FilterGroup } from "@/components/list/list-controls";
import { formatUsd } from "@/lib/money";
import { fmt } from "@/i18n";
import { parseIdList } from "@/lib/search-text";

export const metadata = { title: "חשבונות" };

const dateOf = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);

/** Income and what is owed out, per catalog: the buyers' commission, the consignors' commission, and what the consignors are to receive. */
export default async function FinancePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser("settlement.view");
  const sp = await searchParams;
  const data = await accountsOverview(user, { q: sp.q, catalogIds: parseIdList(sp.catalogId), houseIds: parseIdList(sp.houseId), from: dateOf(sp.saleDateFrom), to: dateOf(sp.saleDateTo) });
  const [catalogs, houses] = await Promise.all([
    db.catalog.findMany({ where: { organizationId: user.organizationId, ...catalogScope(user) }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }], take: 300 }),
    db.auctionHouse.findMany({ where: { organizationId: user.organizationId }, select: { id: true, name: true }, orderBy: { sortOrder: "asc" } }),
  ]);
  const groups: FilterGroup[] = [
    { kind: "multi", key: "houseId", label: "בית מכירות", section: "קטלוגים", options: houses.map((h) => ({ value: h.id, label: h.name })) },
    { kind: "multi", key: "catalogId", label: "קטלוג", section: "קטלוגים", searchable: true, options: catalogs.map((c) => ({ value: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` })) },
    { kind: "range", key: "saleDate", label: "תאריך מכירה", section: "תאריך", type: "date" },
  ];
  const t = data.totals;
  const Row = ({ title, children, cols }: { title: string; children: ReactNode; cols: string }) => (
    <section className="mb-4">
      <h2 className="mb-1.5 text-[12.5px] font-semibold text-muted">{title}</h2>
      <div className={`grid grid-cols-2 divide-x-reverse divide-rule overflow-hidden rounded-xl border border-rule bg-paper shadow-card ${cols}`}>{children}</div>
    </section>
  );
  return (
    <>
      <PageHeader title="חשבונות" meta={<span>הכנסות והתחייבויות לפי קטלוג · הסכומים בדולרים</span>} />
      <PageBody>
        <ListControls className="mb-4" placeholder="חיפוש קטלוג: שם או מספר" searchLabel="חיפוש" groups={groups} />
        <ListResults>
          {data.rows.length === 0 ? (
            <EmptyState title="אין מכירות להצגה">קטלוגים עם לוטים שנמכרו יופיעו כאן.</EmptyState>
          ) : (
            <>
              <div data-testid="finance-summary">
                <Row title="הכנסות" cols="sm:grid-cols-4">
                  <Stat label="סה״כ הכנסות" value={formatUsd(t.income)} tone="green" />
                  <Stat label="מעמלת קונה" value={formatUsd(t.buyerCommission)} />
                  <Stat label="מעמלת מפקיד" value={formatUsd(t.consignorCommission)} sub={t.unresolved ? `${fmt.num(t.unresolved)} לוטים ללא עמלה ידועה (לא נספרו)` : undefined} tone={t.unresolved ? "warn" : undefined} />
                  <Stat label="מכירת מלאי עצמי" value={formatUsd(t.ownStock)} sub="ספרים ללא מפקיד" />
                </Row>
                <Row title="הוצאות והתחייבויות למפקידים" cols="sm:grid-cols-3">
                  <Stat label="מגיע למפקידים" value={formatUsd(t.consignorOwed)} sub="פטיש פחות עמלה" />
                  <Stat label="שולם למפקידים" value={formatUsd(t.consignorPaid)} tone="green" />
                  <Stat label="יתרה למפקידים" value={formatUsd(t.consignorOutstanding)} tone="danger" />
                </Row>
                <Row title="קונים" cols="sm:grid-cols-5">
                  <Stat label="סכום פטיש" value={formatUsd(t.hammer)} sub={`${fmt.num(t.lots)} לוטים`} />
                  <Stat label="חויבו" value={formatUsd(t.buyerCharge)} sub="פטיש, עמלה ומס" />
                  <Stat label="נגבו" value={formatUsd(t.buyerCollected)} tone="green" />
                  <Stat label="יתרה לגבייה" value={formatUsd(t.buyerOutstanding)} tone="danger" />
                  <Stat label="מס שנגבה" value={formatUsd(t.tax)} sub="לא הכנסה" />
                </Row>
              </div>
              <div className="overflow-x-auto rounded-xl border border-rule bg-paper shadow-card">
                <table className="w-full min-w-[1100px] text-[13.5px]" data-testid="finance-table">
                  <thead>
                    <tr className="border-b border-rule bg-stone-2/60 text-[12.5px] text-muted">
                      <th className="px-3 py-2.5 text-start font-medium">קטלוג</th>
                      <th className="px-3 py-2.5 text-end font-medium">פטיש</th>
                      <th className="px-3 py-2.5 text-end font-medium">עמלת קונה</th>
                      <th className="px-3 py-2.5 text-end font-medium">עמלת מפקיד</th>
                      <th className="px-3 py-2.5 text-end font-medium">סה״כ הכנסות</th>
                      <th className="px-3 py-2.5 text-end font-medium">מגיע למפקידים</th>
                      <th className="px-3 py-2.5 text-end font-medium">שולם להם</th>
                      <th className="px-3 py-2.5 text-end font-medium">נגבו מקונים</th>
                      <th className="px-3 py-2.5 text-end font-medium">יתרה לגבייה</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rule">
                    {data.rows.map((r) => (
                      <tr key={r.catalogId}>
                        <td className="px-3 py-3">
                          <Link href={`/catalogs/${r.catalogId}`} className="font-medium hover:underline">
                            {r.house} · {r.number} · {r.name}
                          </Link>
                          <div className="text-[12px] text-muted">
                            {r.saleDate ? `${fmt.date(r.saleDate)} · ` : ""}
                            {fmt.num(r.lots)} לוטים{r.unresolved ? ` · ${fmt.num(r.unresolved)} ללא עמלה ידועה` : ""}
                          </div>
                        </td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.hammer)}</td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.buyerCommission)}</td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.consignorCommission)}</td>
                        <td className="num px-3 py-3 text-end font-semibold">{formatUsd(r.income)}</td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.consignorOwed)}</td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.consignorPaid)}</td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.buyerCollected)}</td>
                        <td className="num px-3 py-3 text-end">{formatUsd(r.buyerOutstanding)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </ListResults>
      </PageBody>
    </>
  );
}
