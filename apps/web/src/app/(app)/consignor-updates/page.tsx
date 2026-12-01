import Link from "next/link";
import { UserRound } from "lucide-react";
import { requirePageUser } from "@/server/auth/principal";
import { db } from "@/server/db";
import { CHANGE_STATUSES, listConsignorChanges, listSchema } from "@/server/services/consignor-changes";
import { Badge } from "@/components/ui/badge";
import { EmptyState, PageBody, PageHeader, Stat } from "@/components/ui/misc";
import { CHANGE_STATUS_LABEL, CHANGE_STATUS_TONE, FIELD_LABEL } from "@/lib/consignor-change-labels";
import { fmt } from "@/i18n";

export const metadata = { title: "עדכוני מפקידים" };

type SP = { status?: string; consignorId?: string; q?: string; from?: string; to?: string; page?: string };

/**
 * "עדכוני מפקידים": one place to see every correction consignors proposed in the portal. By default only what needs
 * handling (waiting + in review), oldest first. Each row opens the comparison on the book's page (inventory or catalog).
 */
export default async function ConsignorUpdatesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePageUser("consignorChange.view");
  const sp = await searchParams;
  const parsed = listSchema.safeParse({ ...sp, consignorId: sp.consignorId || undefined, q: sp.q || undefined, from: sp.from || undefined, to: sp.to || undefined, status: sp.status || undefined });
  const filters = parsed.success ? parsed.data : listSchema.parse({});
  const [data, consignors] = await Promise.all([
    listConsignorChanges(user, filters),
    // only consignors that ever sent something (a short, relevant list)
    db.consignor.findMany({ where: { organizationId: user.organizationId, changeRequests: { some: {} } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const link = (over: Partial<SP>) => {
    const p = new URLSearchParams();
    const merged = { status: filters.status === "open" ? undefined : filters.status, consignorId: filters.consignorId, q: filters.q, from: filters.from, to: filters.to, page: undefined as string | undefined, ...over };
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, String(v));
    const s = p.toString();
    return `/consignor-updates${s ? `?${s}` : ""}`;
  };
  const statusOptions: { value: string; label: string }[] = [
    { value: "open", label: "דורש טיפול (ממתין + בטיפול)" },
    { value: "all", label: "הכול" },
    ...CHANGE_STATUSES.map((s) => ({ value: s, label: CHANGE_STATUS_LABEL[s] })),
  ];

  return (
    <>
      <PageHeader title="עדכוני מפקידים" meta={<span>תיקונים שהמפקידים הציעו בפורטל לכותרת ולתיאור של ספריהם. הנוסח הרשמי משתנה רק לאחר אישור.</span>} />
      <PageBody className="space-y-4">
        <div className="card grid grid-cols-1 divide-y divide-rule sm:grid-cols-3 sm:divide-x sm:divide-y-0 sm:divide-x-reverse">
          <Stat label="ממתינות לבדיקה" value={fmt.num(data.counts.submitted)} tone="accent" href={link({ status: "SUBMITTED" })} />
          <Stat label="בטיפול" value={fmt.num(data.counts.inReview)} tone="info" href={link({ status: "IN_REVIEW" })} />
          <Stat label="אושרו בשבוע האחרון" value={fmt.num(data.counts.approvedRecent)} tone="green" href={link({ status: "APPROVED" })} />
        </div>

        <form className="card flex flex-wrap items-end gap-3 px-4 py-3 text-[13px]" action="/consignor-updates" method="get" role="search" aria-label="סינון עדכוני מפקידים">
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-muted">מצב</span>
            <select name="status" defaultValue={filters.status} className="h-9 rounded-md border border-rule-strong bg-paper px-2">
              {statusOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-muted">מפקיד</span>
            <select name="consignorId" defaultValue={filters.consignorId ?? ""} className="h-9 min-w-40 rounded-md border border-rule-strong bg-paper px-2">
              <option value="">כל המפקידים</option>
              {consignors.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-muted">מתאריך</span>
            <input type="date" name="from" defaultValue={filters.from ?? ""} className="h-9 rounded-md border border-rule-strong bg-paper px-2" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-muted">עד תאריך</span>
            <input type="date" name="to" defaultValue={filters.to ?? ""} className="h-9 rounded-md border border-rule-strong bg-paper px-2" />
          </label>
          <label className="flex min-w-48 flex-1 flex-col gap-1">
            <span className="text-[12px] text-muted">שם ספר או מספר מלאי</span>
            <input type="search" name="q" defaultValue={filters.q ?? ""} className="h-9 rounded-md border border-rule-strong bg-paper px-2" />
          </label>
          <button type="submit" className="h-9 rounded-md bg-ink px-4 font-medium text-paper hover:bg-[#2d2b28]">
            סינון
          </button>
          <Link href="/consignor-updates" className="h-9 content-center px-2 text-muted hover:underline">
            ניקוי
          </Link>
        </form>

        <div className="card overflow-hidden">
          {data.rows.length === 0 ? (
            <EmptyState icon={<UserRound />} title={filters.status === "open" ? "אין עדכונים שממתינים לטיפול" : "לא נמצאו עדכונים"}>
              כשמפקיד שולח תיקונים מהפורטל, הם מופיעים כאן ובדף הספר עד להחלטה.
            </EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-[13.5px]">
                <thead>
                  <tr className="border-b border-rule text-[12.5px] text-muted">
                    <th className="px-4 py-2.5 text-start font-medium">ספר</th>
                    <th className="px-2 py-2.5 text-start font-medium">מפקיד</th>
                    <th className="px-2 py-2.5 text-start font-medium">נשלח על ידי</th>
                    <th className="px-2 py-2.5 text-start font-medium">מועד שליחה</th>
                    <th className="px-2 py-2.5 text-start font-medium">שדות</th>
                    <th className="px-2 py-2.5 text-start font-medium">מצב</th>
                    <th className="px-4 py-2.5 text-start font-medium">פתיחה</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rule">
                  {data.rows.map((r) => (
                    <tr key={r.id} className="hover:bg-stone-2" data-testid="consignor-update-row">
                      <td className="max-w-72 px-4 py-2">
                        <div className="truncate font-medium">{r.item.title}</div>
                        <div className="num font-mono text-[12px] text-muted">{r.item.inventoryNumber}</div>
                      </td>
                      <td className="px-2 py-2">
                        <Link href={`/consignors/${r.consignor.id}`} className="hover:underline">
                          {r.consignor.name}
                        </Link>
                      </td>
                      <td className="px-2 py-2">{r.submittedBy}</td>
                      <td className="num px-2 py-2 text-[12.5px]">{fmt.dateTime(new Date(r.submittedAt))}</td>
                      <td className="px-2 py-2 text-[12.5px]">{r.changedFields.map((f) => FIELD_LABEL[f]).join(", ")}</td>
                      <td className="px-2 py-2">
                        <Badge tone={CHANGE_STATUS_TONE[r.status]}>{CHANGE_STATUS_LABEL[r.status]}</Badge>
                        {r.decidedBy && <div className="mt-0.5 text-[11.5px] text-muted">{r.decidedBy}</div>}
                      </td>
                      <td className="px-4 py-2 text-[12.5px]">
                        <div className="flex flex-col gap-0.5">
                          <Link href={`/inventory/${r.item.id}#consignor-changes`} className="font-medium text-ink hover:underline">
                            להשוואה (מלאי)
                          </Link>
                          {r.lotId && (
                            <Link href={`/lots/${r.lotId}?book=${r.item.id}#consignor-changes`} className="text-ink-2 hover:underline">
                              בדף הקטלוג
                            </Link>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        {data.pages > 1 && (
          <nav aria-label="דפים" className="flex items-center justify-center gap-2 text-[13px]">
            {data.page > 1 && (
              <Link href={link({ page: String(data.page - 1) })} className="rounded-md px-3 py-1.5 hover:bg-stone">
                הקודם
              </Link>
            )}
            <span className="text-muted">
              עמוד <span className="num">{data.page}</span> מתוך <span className="num">{data.pages}</span>
            </span>
            {data.page < data.pages && (
              <Link href={link({ page: String(data.page + 1) })} className="rounded-md px-3 py-1.5 hover:bg-stone">
                הבא
              </Link>
            )}
          </nav>
        )}
      </PageBody>
    </>
  );
}
