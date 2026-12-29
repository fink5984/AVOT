import Link from "next/link";
import { requirePageUser } from "@/server/auth/principal";
import { db } from "@/server/db";
import { catalogScope } from "@/server/auth/houses";
import { accountsOverview } from "@/server/finance/accounts";
import { PageBody, PageHeader, Stat, EmptyState } from "@/components/ui/misc";
import { QuickFilter } from "@/components/sales/quick-filter";
import { CatalogSelect } from "@/components/sales/catalog-select";
import { formatUsd } from "@/lib/money";
import { fmt } from "@/i18n";
import { parseIdList } from "@/lib/search-text";

export const metadata = { title: "חשבונות" };

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
/** the first day of a period ("month", "30d", "year"), or nothing for all time */
function periodStart(period: string | undefined): string | undefined {
  const now = new Date();
  if (period === "month") return isoDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
  if (period === "30d") return isoDay(new Date(now.getTime() - 30 * 86400_000));
  if (period === "year") return isoDay(new Date(Date.UTC(now.getUTCFullYear(), 0, 1)));
  return undefined;
}

/**
 * The house's accounts in four numbers and a table: what came in (the buyers' and the consignors' commission), what is
 * owed to the consignors, and what is still to collect from the buyers - for one catalog or all, for a period.
 */
export default async function FinancePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser("settlement.view");
  const sp = await searchParams;
  const period = ["month", "30d", "year"].includes(sp.period ?? "") ? sp.period : undefined;
  const data = await accountsOverview(user, { catalogIds: parseIdList(sp.catalogId), from: periodStart(period) });
  const catalogs = await db.catalog.findMany({ where: { organizationId: user.organizationId, ...catalogScope(user) }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }], take: 300 });
  const t = data.totals;
  return (
    <>
      <PageHeader title="חשבונות" meta={<span>הכנסות והתחייבויות · הסכומים בדולרים</span>} />
      <PageBody>
        <div className="mb-4 flex flex-wrap items-center gap-3" data-testid="finance-filters">
          <CatalogSelect catalogs={catalogs.map((c) => ({ id: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` }))} />
          <QuickFilter
            path="/finance"
            sp={sp}
            name="period"
            className="mb-0"
            options={[
              { label: "כל התקופות", value: null },
              { label: "החודש", value: "month" },
              { label: "30 ימים", value: "30d" },
              { label: "השנה", value: "year" },
            ]}
          />
        </div>
        {data.rows.length === 0 ? (
          <EmptyState title="אין מכירות להצגה">קטלוגים עם לוטים שנמכרו יופיעו כאן.</EmptyState>
        ) : (
          <>
            <div className="mb-5 grid grid-cols-2 divide-x-reverse divide-rule overflow-hidden rounded-xl border border-rule bg-paper shadow-card lg:grid-cols-4" data-testid="finance-summary">
              <Stat label="הכנסות" value={formatUsd(t.income)} tone="green" sub={`עמלת קונה ${formatUsd(t.buyerCommission)} · עמלת מפקיד ${formatUsd(t.consignorCommission)}`} />
              <Stat label="מגיע למפקידים" value={formatUsd(t.consignorOwed)} sub={`שולם ${formatUsd(t.consignorPaid)}`} />
              <Stat label="יתרה למפקידים" value={formatUsd(t.consignorOutstanding)} tone="warn" />
              <Stat label="יתרה לגבייה מקונים" value={formatUsd(t.buyerOutstanding)} tone="danger" sub={`נגבו ${formatUsd(t.buyerCollected)} מתוך ${formatUsd(t.buyerCharge)}${Number(t.shippingCollected) > 0 ? ` · מזה משלוח ${formatUsd(t.shippingCollected)}` : ""}`} />
            </div>
            {t.unresolved > 0 && <p className="mb-3 rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-[#6b4105]">ל־{fmt.num(t.unresolved)} לוטים של מפקידים אין עמלה מוגדרת, ולכן עמלת המפקיד נמוכה מהאמת עד שתוגדר.</p>}
            <div className="overflow-x-auto rounded-xl border border-rule bg-paper shadow-card">
              <table className="w-full min-w-[820px] text-[13.5px]" data-testid="finance-table">
                <thead>
                  <tr className="border-b border-rule bg-stone-2/60 text-[12.5px] text-muted">
                    <th className="px-3 py-2.5 text-start font-medium">קטלוג</th>
                    <th className="px-3 py-2.5 text-end font-medium">פטיש</th>
                    <th className="px-3 py-2.5 text-end font-medium">הכנסות</th>
                    <th className="px-3 py-2.5 text-end font-medium">מפקידים</th>
                    <th className="px-3 py-2.5 text-end font-medium">קונים</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rule">
                  {data.rows.map((r) => (
                    <tr key={r.catalogId} className="align-top">
                      <td className="px-3 py-3">
                        <Link href={`/catalogs/${r.catalogId}`} className="font-medium hover:underline">
                          {r.house} · {r.number} · {r.name}
                        </Link>
                        <div className="text-[12px] text-muted">
                          {r.saleDate ? `${fmt.date(r.saleDate)} · ` : ""}
                          {fmt.num(r.lots)} לוטים{r.unresolved ? ` · ${fmt.num(r.unresolved)} ללא עמלה ידועה` : ""}
                        </div>
                      </td>
                      <td className="num px-3 py-3 text-end">
                        {formatUsd(r.hammer)}
                        <div className="text-[11.5px] text-muted">מס {formatUsd(r.tax)}</div>
                      </td>
                      <td className="num px-3 py-3 text-end">
                        <b>{formatUsd(r.income)}</b>
                        <div className="text-[11.5px] text-muted">
                          קונה {formatUsd(r.buyerCommission)} · מפקיד {formatUsd(r.consignorCommission)}
                          {r.ownStock !== "0.00" ? ` · מלאי עצמי ${formatUsd(r.ownStock)}` : ""}
                        </div>
                      </td>
                      <td className="num px-3 py-3 text-end">
                        {formatUsd(r.consignorOwed)}
                        <div className="text-[11.5px] text-muted">
                          שולם {formatUsd(r.consignorPaid)} · יתרה {formatUsd(r.consignorOutstanding)}
                        </div>
                      </td>
                      <td className="num px-3 py-3 text-end">
                        {formatUsd(r.buyerCharge)}
                        <div className="text-[11.5px] text-muted">
                          נגבו {formatUsd(r.buyerCollected)} · יתרה {formatUsd(r.buyerOutstanding)}{Number(r.shippingCollected) > 0 ? ` · מזה משלוח ${formatUsd(r.shippingCollected)}` : ""}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </PageBody>
    </>
  );
}
