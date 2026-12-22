import { notFound } from "next/navigation";
import { requirePageUser } from "@/server/auth/principal";
import { can, canUser } from "@/server/auth/permissions";
import { BidspiritStrip } from "@/components/bidspirit/catalog-strip";
import { NewSaleDialog } from "@/components/bidspirit/new-sale-dialog";
import { connectionOfHouse } from "@/server/bidspirit/connection";
import { createSaleBlockers } from "@/server/bidspirit/sales";
import { db } from "@/server/db";
import { Lock } from "lucide-react";
import { catalogIsPublic } from "@/server/services/consignor-sale-state";
import { listLots } from "@/server/services/lots";
import { listTemplates } from "@/server/services/sale-import";
import { healLotNumbers } from "@/server/services/lot-members";
import { canSeeHouse, catalogScope } from "@/server/auth/houses";
import { HouseMark } from "@/components/house-mark";
import { CatalogStatusBadge } from "@/components/ui/badge";
import { PageHeader, Progress } from "@/components/ui/misc";
import { fmt } from "@/i18n";
import { LotsTable, type LotRow } from "./lots-table";
import { CatalogHeaderActions } from "./catalog-header-actions";
import { CatalogFinance } from "@/components/finance/catalog-finance";

export async function generateMetadata({ params }: { params: Promise<{ catalogId: string }> }) {
  const { catalogId } = await params;
  const c = await db.catalog.findUnique({ where: { id: catalogId }, select: { number: true, name: true } }).catch(() => null);
  return { title: c ? `קטלוג ${c.number} · ${c.name}` : "קטלוג" };
}

export default async function CatalogPage({ params, searchParams }: { params: Promise<{ catalogId: string }>; searchParams: Promise<{ status?: string; sale?: string }> }) {
  const user = await requirePageUser("catalog.view");
  const { catalogId } = await params;
  const { status, sale: saleStep } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(catalogId)) notFound();
  const catalog = await db.catalog.findFirst({ where: { id: catalogId, organizationId: user.organizationId }, include: { auctionHouse: true } });
  if (!catalog || !canSeeHouse(user, catalog.auctionHouseId)) notFound();

  const locked = catalogIsPublic(catalog);
  // lot numbers always run 1..N: closes gaps left by earlier merges or deletions
  await healLotNumbers(catalogId).catch(() => undefined);
  const [lots, otherCatalogs, categoryRows] = await Promise.all([
    listLots(user, catalogId),
    db.catalog.findMany({
      where: { organizationId: user.organizationId, id: { not: catalogId }, status: { not: "ARCHIVED" }, ...catalogScope(user) },
      select: { id: true, number: true, name: true, auctionHouse: { select: { name: true } } },
      orderBy: [{ auctionHouse: { sortOrder: "asc" } }, { updatedAt: "desc" }],
    }),
    db.category.findMany({ where: { organizationId: user.organizationId, active: true }, orderBy: [{ kind: "asc" }, { sortOrder: "asc" }], select: { id: true, name: true, kind: true } }),
  ]);

  const rows: LotRow[] = lots.map((l) => ({
    id: l.id,
    lotNumber: l.lotNumber,
    sortOrder: l.sortOrder,
    title: l.title,
    subtitle: l.subtitle,
    author: l.author,
    status: l.status,
    photoCount: l.photoCount,
    counts: l.counts,
    thumbAssetId: l.thumbAssetId,
    updatedAt: l.updatedAt.toISOString(),
    inventoryItemId: l.inventoryItemId,
    inventoryNumber: l.inventoryNumber,
    assignmentStatus: l.assignmentStatus,
    commercialStatus: l.commercialStatus,
    locationLabel: l.locationLabel,
    startingPrice: l.startingPrice,
    priceVersion: l.priceVersion,
    bookCount: l.bookCount,
    books: l.books.map((b) => ({ itemId: b.itemId, inventoryNumber: b.inventoryNumber, title: b.title, locationLabel: b.locationLabel, consignorId: b.consignorId, openNotes: b.openNotes, ai: b.ai })),
    openNotes: l.openNotes,
    consignorChanges: l.consignorChanges,
    hidden: l.hidden === true,
    consignorId: l.consignorId,
    consignorName: l.consignorName,
    review: l.review,
    bibliography: l.bibliography,
    itemTypes: l.itemTypes,
    categoryIds: l.categoryIds,
  }));
  // the status line is computed only for a catalog that is linked to a sale
  const linked = canUser(user, "bidspirit.view") && (await db.externalSale.count({ where: { catalogId, unlinkedAt: null } })) > 0;
  // right after the catalog was created, when its house is connected to Bidspirit
  const connection = saleStep === "new" && !linked && canUser(user, "bidspirit.sync") ? await connectionOfHouse(catalog.auctionHouseId) : null;
  const templates = can(user.role, "sales.import") ? await listTemplates(user.organizationId) : [];
  const activeLots = lots.filter((l) => l.assignmentStatus === "ACTIVE").length;
  const sold = lots.filter((l) => l.commercialStatus === "SOLD").length;
  const done = lots.filter((l) => l.status === "COMPLETED").length;
  const photos = lots.reduce((a, l) => a + l.photoCount, 0);

  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: "בתי מכירות", href: "/houses" }, { label: catalog.auctionHouse.name, href: `/houses/${catalog.auctionHouse.slug}` }, { label: `קטלוג ${catalog.number}` }]}
        eyebrow={<HouseMark name={catalog.auctionHouse.name} color={catalog.auctionHouse.accentColor} />}
        title={catalog.name}
        meta={
          <>
            <CatalogStatusBadge status={catalog.status} />
            {locked && <span className="inline-flex items-center gap-1 text-ink-2" title="הקטלוג פורסם לציבור: הסדר, ההגדרות והמחירים נעולים"><Lock className="size-3.5" />פורסם · נעול</span>}
            <span>
              <span className="num">{lots.length}</span> פריטים · <span className="num">{fmt.num(photos)}</span> תמונות
            </span>
            {activeLots !== lots.length && <span><span className="num">{activeLots}</span> בשיוך פעיל</span>}
            {sold > 0 && <span><span className="num">{sold}</span> נמכרו</span>}
            {catalog.saleDate && <span>מכירה {fmt.date(catalog.saleDate)}</span>}
          </>
        }
        actions={
          <>
          {canUser(user, "commission.view") && <CatalogFinance catalogId={catalog.id} canEdit={canUser(user, "commission.edit")} canCorrect={canUser(user, "finance.correct")} />}
          <CatalogHeaderActions
            catalogId={catalog.id}
            catalogNumber={catalog.number}
            canImport={can(user.role, "lot.create")}
            canExport={can(user.role, "export.create")}
            missingPrices={lots.filter((l) => l.assignmentStatus === "ACTIVE" && l.startingPrice === null).length}
            canClose={can(user.role, "sale.finish") && catalog.status !== "ARCHIVED"}
            canImportSales={can(user.role, "sales.import")}
            templates={templates}
            activeLots={activeLots}
            canBidspirit={canUser(user, "bidspirit.view")}
          />
          </>
        }
      >
        {lots.length > 0 && (
          <div className="mt-5 flex max-w-xl items-center gap-3">
            <Progress value={done} max={lots.length} className="h-2" />
            <span className="shrink-0 text-[13px] text-muted">
              <span className="num font-semibold text-ink">{Math.round((done / lots.length) * 100)}%</span> הושלמו ·{" "}
              <span className="num">{done}</span>/<span className="num">{lots.length}</span>
            </span>
          </div>
        )}
        {linked && <BidspiritStrip catalogId={catalog.id} />}
      </PageHeader>
      {connection && <NewSaleDialog catalogId={catalog.id} name={catalog.name} number={catalog.number} date={catalog.saleDate?.toISOString().slice(0, 10) ?? null} blockers={createSaleBlockers(connection)} />}
      <LotsTable
        catalogId={catalog.id}
        locked={locked}
        catalogLabel={`${catalog.number} · ${catalog.name}`}
        lots={rows}
        categories={categoryRows.map((c) => ({ id: c.id, label: c.kind === "ATTRIBUTE" ? `מאפיין: ${c.name}` : c.name }))}
        initialStatus={status ?? "ALL"}
        otherCatalogs={otherCatalogs.map((c) => ({ id: c.id, number: c.number, name: c.name, house: c.auctionHouse.name }))}
        perms={{
          create: can(user.role, "lot.create"),
          edit: can(user.role, "lot.edit"),
          status: can(user.role, "lot.status"),
          capture: can(user.role, "photo.capture"),
          commercial: can(user.role, "commercial.edit"),
          assign: can(user.role, "catalog.assign"),
          ai: can(user.role, "ai.analyze"),
          price: can(user.role, "lot.price.edit"),
        }}
      />
    </>
  );
}
