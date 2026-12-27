import Link from "next/link";
import { notFound } from "next/navigation";
import { Mail, Phone } from "lucide-react";
import { requirePageUser } from "@/server/auth/principal";
import { can, canUser } from "@/server/auth/permissions";
import { listPortalAccess } from "@/server/services/consignor-access";
import { PortalAccessPanel } from "@/components/consignors/portal-access-panel";
import { AppError } from "@/server/errors";
import { db } from "@/server/db";
import { catalogScope } from "@/server/auth/houses";
import { getConsignor } from "@/server/services/consignors";
import { getAgreement, itemFilterSchema, listConsignorItems } from "@/server/finance/commissions";
import { consignorFigures } from "@/server/finance/overview";
import { consignorAccrued } from "@/server/finance/accounts";
import { COMMERCIAL_STATUSES, ITEM_TYPES, PHOTO_STATUSES } from "@avot/shared";
import { Badge } from "@/components/ui/badge";
import { PageBody, PageHeader, Panel } from "@/components/ui/misc";
import { ListControls, ListResults, type FilterGroup } from "@/components/list/list-controls";
import { ConsignorItems } from "@/components/finance/consignor-items";
import { AgreementPanel, DocumentsPanel } from "@/components/finance/agreement-panel";
import { HistoryList } from "@/components/finance/history-list";
import { SettlementsSection, TabLinks } from "@/components/finance/settlements-section";
import { fmt, t } from "@/i18n";
import { formatRate } from "@/lib/commission";
import { formatUsd } from "@/lib/money";
import { ConsignorCardActions } from "../consignor-card-actions";

export const metadata = { title: "כרטיס מפקיד" };
const PAGE_SIZE = 60;

type Search = Record<string, string | undefined>;

/** A consignor's card: their items (with pictures), their details and agreement, and their settlements. */
export default async function ConsignorCardPage({ params, searchParams }: { params: Promise<{ consignorId: string }>; searchParams: Promise<Search> }) {
  const user = await requirePageUser("consignor.view");
  const { consignorId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(consignorId)) notFound();
  const consignor = await getConsignor(user, consignorId).catch((e) => (e instanceof AppError && e.code === "NOT_FOUND" ? null : Promise.reject(e)));
  if (!consignor) notFound();
  const sp = await searchParams;
  const perms = { view: canUser(user, "commission.view"), edit: canUser(user, "commission.edit"), correct: canUser(user, "finance.correct") };
  const seeSettlements = canUser(user, "settlement.view");
  const tab = sp.tab === "details" ? "details" : sp.tab === "settlements" && seeSettlements ? "settlements" : "items";
  const [figures, agreement] = await Promise.all([consignorFigures(user, [consignorId]), perms.view ? getAgreement(user, consignorId) : null]);
  const f = figures.get(consignorId)!;
  // earned from sold lots that no approved settlement counted yet (a sale still open, or not yet settled)
  const accrued = seeSettlements ? (await consignorAccrued(user, [consignorId])).get(consignorId) : undefined;
  const link = (patch: Search) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v) p.set(k, v);
    const s = p.toString();
    return `/consignors/${consignorId}${s ? `?${s}` : ""}`;
  };

  const stats: [string, React.ReactNode][] = [
    ["פריטים", fmt.num(f.items)],
    ["במלאי", fmt.num(f.inStock)],
    ["נמכרו", fmt.num(f.sold)],
    ...(perms.view
      ? ([
          ["עמלת ברירת מחדל", formatRate(agreement!.rate, "לפי פריט")],
          ["עמלות חריגות", fmt.num(f.custom ?? 0)],
          ["ללא עמלה", fmt.num(f.missing ?? 0)],
        ] as [string, React.ReactNode][])
      : []),
    ...(accrued ? ([["צבור, טרם הותחשב", <bdi dir="ltr" key="a">{formatUsd(accrued.net)}</bdi>]] as [string, React.ReactNode][]) : []),
    ...(f.balances ? ([["יתרה לתשלום", <bdi dir="ltr" key="b">{f.balances.length ? f.balances.map((b) => formatUsd(b.amount)).join(" · ") : formatUsd("0.00")}</bdi>]] as [string, React.ReactNode][]) : []),
  ];

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: "מפקידים", href: "/consignors" }, { label: consignor.name }]}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {consignor.name}
            {consignor.archived && <Badge tone="neutral">בארכיון</Badge>}
          </span>
        }
        meta={
          <>
            <span>
              <span className="num">{fmt.num(consignor.bookCount)}</span> ספרים משויכים
            </span>
            {consignor.phone && (
              <span className="inline-flex items-center gap-1">
                <Phone className="size-3.5" />
                <bdi className="num">{consignor.phone}</bdi>
              </span>
            )}
            {consignor.email && (
              <span className="inline-flex items-center gap-1">
                <Mail className="size-3.5" />
                <bdi>{consignor.email}</bdi>
              </span>
            )}
          </>
        }
        actions={can(user.role, "consignor.manage") ? <ConsignorCardActions consignor={consignor} /> : undefined}
      >
        <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2" data-testid="consignor-figures">
          {stats.map(([label, value]) => (
            <div key={label} className="flex items-baseline gap-2">
              <dt className="text-[12.5px] text-muted">{label}</dt>
              <dd className="num text-[16px] font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        <TabLinks
          current={tab}
          tabs={[
            { id: "items", label: "פריטים", href: `/consignors/${consignorId}` },
            { id: "details", label: "פרטים והסכם", href: `/consignors/${consignorId}?tab=details` },
            ...(seeSettlements ? [{ id: "settlements", label: "התחשבנויות", href: `/consignors/${consignorId}?tab=settlements` }] : []),
          ]}
        />
      </PageHeader>
      <PageBody className="space-y-4">
        {tab === "details" && <Details />}
        {tab === "settlements" && <SettlementsSection user={user} params={sp} consignorId={consignorId} />}
        {tab === "items" && <Items />}
      </PageBody>
    </>
  );

  async function Details() {
    const portalAccess = canUser(user, "consignorPortal.manage") ? await listPortalAccess(user, consignorId) : null;
    return (
      <>
        <Panel title="פרטי קשר" bodyClassName="space-y-1 px-5 py-4 text-[13.5px]">
          <div>
            טלפון: <bdi className="num">{consignor!.phone ?? "—"}</bdi>
          </div>
          <div>
            דוא״ל: <bdi>{consignor!.email ?? "—"}</bdi>
          </div>
          <p className="whitespace-pre-line text-ink-2">{consignor!.notes}</p>
        </Panel>
        {agreement && <AgreementPanel consignorId={consignorId} initial={agreement} canEdit={perms.edit} />}
        {canUser(user, "agreement.manage") && <DocumentsPanel consignorId={consignorId} />}
        {portalAccess && <PortalAccessPanel consignorId={consignorId} consignorName={consignor!.name} archived={consignor!.archived} access={portalAccess} />}
        {perms.view && (
          <Panel title="היסטוריית שינויים כספיים">
            <HistoryList consignorId={consignorId} refresh={agreement!.version} />
          </Panel>
        )}
      </>
    );
  }

  async function Items() {
    const filter = Object.fromEntries(Object.entries(itemFilterSchema.catch({}).parse(sp)).filter(([, v]) => v)) as Record<string, string>;
    const page = Math.max(1, Number(sp.page ?? 1) || 1);
    const view = sp.view === "list" ? "list" : "grid";
    const [books, catalogs] = await Promise.all([
      listConsignorItems(user, consignorId, filter, page, PAGE_SIZE),
      can(user.role, "catalog.view") ? db.catalog.findMany({ where: { organizationId: user.organizationId, ...catalogScope(user) }, select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 200 }) : [],
    ]);
    const options = <T extends string>(values: readonly T[], label: Record<T, string>) => values.map((v) => ({ value: v, label: label[v] }));
    const groups: FilterGroup[] = [
      ...(perms.view
        ? ([
            { kind: "multi", key: "ckind", label: "עמלה", section: "עמלת מוכר", options: [{ value: "default", label: "ברירת מחדל" }, { value: "custom", label: "חריגה (מיוחדת)" }, { value: "missing", label: "חסרה" }] },
            { kind: "text", key: "crate", label: "אחוז עמלה מסוים", section: "עמלת מוכר", placeholder: "למשל 12.5" },
          ] satisfies FilterGroup[])
        : []),
      { kind: "multi", key: "type", label: "סוג פריט", section: "פריט", options: options(ITEM_TYPES, t.itemType) },
      { kind: "multi", key: "photo", label: "מצב צילום", section: "פריט", options: options(PHOTO_STATUSES, t.photoStatus) },
      { kind: "multi", key: "comm", label: "מצב מכירה", section: "פריט", options: options(COMMERCIAL_STATUSES, t.commercialStatus) },
      ...(catalogs.length ? ([{ kind: "multi", key: "catalogs", label: "קטלוג", section: "פריט", searchable: true, options: catalogs.map((c) => ({ value: c.id, label: `${c.auctionHouse.name} · ${c.number} · ${c.name}` })) }] satisfies FilterGroup[]) : []),
      { kind: "range", key: "added", label: "תאריך קליטה", section: "פריט", type: "date" },
    ];
    const pages = Math.max(1, Math.ceil(books.total / PAGE_SIZE));
    const at = (p: number) => link({ page: p > 1 ? String(p) : undefined });
    return (
      <div>
        <ListControls placeholder="חיפוש לפי שם או מספר פריט" searchLabel="חיפוש בפריטי המפקיד" groups={groups} />
        <ListResults>
          <ConsignorItems
            consignorId={consignorId}
            items={books.items}
            total={books.total}
            filter={filter}
            view={view}
            viewHref={{ grid: link({ view: undefined }), list: link({ view: "list" }) }}
            perms={perms}
            defaultRate={agreement?.rate ?? null}
          />
        </ListResults>
        {pages > 1 && (
          <nav aria-label="דפים" className="mt-4 flex items-center justify-center gap-2 text-[13px]">
            {page > 1 && (
              <Link href={at(page - 1)} className="rounded-md px-3 py-1.5 hover:bg-stone">
                הקודם
              </Link>
            )}
            <span className="text-muted">
              עמוד <span className="num">{page}</span> מתוך <span className="num">{pages}</span>
            </span>
            {page < pages && (
              <Link href={at(page + 1)} className="rounded-md px-3 py-1.5 hover:bg-stone">
                הבא
              </Link>
            )}
          </nav>
        )}
      </div>
    );
  }
}
