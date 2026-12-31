import { notFound, redirect } from "next/navigation";
import { AI_TEXT_LOCK_MESSAGE, isAiBusy } from "@/lib/ai-lock";
import Link from "next/link";
import { currentLotOf, movedOnLotIds } from "@/server/services/moved-lots";
import { Camera, ChevronLeft, ChevronRight, Library, MapPin } from "lucide-react";
import { PHOTO_CATEGORIES, type PhotoCategory } from "@avot/shared";
import { requirePageUser } from "@/server/auth/principal";
import { can, canUser } from "@/server/auth/permissions";
import { BidspiritLotPanel } from "@/components/bidspirit/lot-panel";
import { db } from "@/server/db";
import { lotProgress } from "@/server/services/lots";
import { memberCounts } from "@/server/services/lot-members";
import { CombinedLotView } from "./combined/combined-view";
import { listAssets } from "@/server/services/assets";
import { toAssetDto } from "@/server/services/asset-dto";
import { ButtonLink } from "@/components/ui/button";
import { CommercialStatusBadge, LotStatusBadge } from "@/components/ui/badge";
import { canSeeHouse } from "@/server/auth/houses";
import { HouseMark } from "@/components/house-mark";
import { PageHeader } from "@/components/ui/misc";
import { PhotographerNotes } from "@/components/photographer-notes";
import { fmt, t } from "@/i18n";
import { cn } from "@/lib/cn";
import { Gallery } from "./gallery/gallery-client";
import { LotControls, LotDetails, LotMenu, LotNotes } from "./lot-client";
import { CATALOG_MANAGED_MESSAGE, isConsignorManaged } from "@/server/services/catalog-ownership";
import { LotDisplayPanel } from "./lot-display";
import { LotPricePanel } from "@/components/lot-price-panel";
import { publishLockOfLot, SOLD_LOCK_MESSAGE } from "@/server/services/publish-lock";
import { SalePanel } from "@/components/sales/sale-panel";
import { locationInclude, locationLabel } from "@/server/services/location-label";
import { ITEM_FORMAT_FIELDS, readTextFormat, segmentsFor } from "@/lib/rich-text";
import { getItemDetail } from "@/server/services/inventory";
import { getAiState } from "@/server/services/ai-analysis";
import { draftComparison, lotOpenForCatalogText } from "@/server/services/lot-sync";
import { AiLabButton } from "@/components/ai/ai-lab-button";
import { BookWorkspace } from "@/components/inventory/book-workspace";
import { ReviewNotesButton } from "@/components/review-notes/review-notes-button";
import { listReviewNotes } from "@/server/services/review-notes";
import { BookHistory } from "@/components/inventory/book-history";
import { CatalogDraftBanner } from "./catalog-draft-banner";
import { AiAnalyzeButton } from "@/components/ai/ai-button";
import { LotGalleryPanel } from "@/components/ai2/lot-catalog-panels";

export async function generateMetadata({ params }: { params: Promise<{ lotId: string }> }) {
  const { lotId } = await params;
  const lot = await db.lot.findUnique({ where: { id: lotId }, select: { lotNumber: true, title: true } }).catch(() => null);
  return { title: lot ? `${lot.lotNumber} · ${lot.title}` : "פריט" };
}

/**
 * One screen per book: status, photo requirements, the photos themselves
 * (organise, download, import) and the book's details — no separate gallery page.
 */
export default async function LotPage({ params, searchParams }: { params: Promise<{ lotId: string }>; searchParams: Promise<{ category?: string; book?: string }> }) {
  const user = await requirePageUser("catalog.view");
  const { lotId } = await params;
  const { category, book } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(lotId)) notFound();
  const lot = await db.lot.findFirst({
    where: { id: lotId, organizationId: user.organizationId },
    include: { catalog: { include: { auctionHouse: true } }, item: { include: { currentLocation: { include: locationInclude }, consignor: { select: { id: true, name: true } } } } },
  });
  if (!lot || !canSeeHouse(user, lot.catalog.auctionHouseId)) notFound();
  // an old link to a book that moved on leads to where it is now
  const movedOn = await movedOnLotIds({ catalogIds: [lot.catalogId] });
  if (movedOn.includes(lot.id)) {
    const now = await currentLotOf(lot.id);
    if (now) redirect(`/lots/${now}`);
  }
  // several books sold as one lot: the combined view (books, shared gallery, shared description)
  if ((await memberCounts([lot.id])).get(lot.id)! > 1) return <CombinedLotView lot={lot} user={user} selectedBook={book} />;

  // the book behind this lot: the SAME editing environment as the book's page in the inventory (one source of truth: the book)
  const [detail, ai, lastVersion] = await Promise.all([getItemDetail(user, lot.inventoryItemId), getAiState(user, lot.inventoryItemId), db.lotDescriptionVersion.aggregate({ where: { lotId: lot.id }, _max: { version: true } })]);
  if (!detail) notFound();
  const draft = draftComparison(lot.item, lot);
  const [progress, prev, next, assets, siblings] = await Promise.all([
    lotProgress(lot.id),
    db.lot.findFirst({ where: { catalogId: lot.catalogId, mergedIntoLotId: null, id: { notIn: movedOn }, lotNumber: { lt: lot.lotNumber } }, orderBy: { lotNumber: "desc" }, select: { id: true, lotNumber: true } }),
    db.lot.findFirst({ where: { catalogId: lot.catalogId, mergedIntoLotId: null, id: { notIn: movedOn }, lotNumber: { gt: lot.lotNumber } }, orderBy: { lotNumber: "asc" }, select: { id: true, lotNumber: true } }),
    listAssets(user.organizationId, lot.inventoryItemId),
    db.lot.findMany({ where: { catalogId: lot.catalogId, mergedIntoLotId: null, id: { not: lot.id, notIn: movedOn } }, select: { id: true, lotNumber: true, title: true }, orderBy: { lotNumber: "asc" } }),
  ]);

  const unmet = progress.filter((p) => !p.satisfied).map((p) => t.category[p.category]);
  const publishLock = await publishLockOfLot(user, lot.id);
  const textLock = publishLock?.sold ? SOLD_LOCK_MESSAGE : publishLock && !publishLock.open ? "הקטלוג פורסם לציבור: התוכן והמחיר נעולים. אפשר לפתוח לעריכה באישור מנהל (למעלה בעמוד)." : isAiBusy(lot.item.aiStatus) ? AI_TEXT_LOCK_MESSAGE : user.role !== "ADMIN" && (await isConsignorManaged(user.organizationId, lot.item.consignorId)) ? CATALOG_MANAGED_MESSAGE : null;
  const canCapture = can(user.role, "photo.capture");
  const canEdit = can(user.role, "lot.edit");
  const initialCategory = PHOTO_CATEGORIES.includes(category as PhotoCategory) ? (category as PhotoCategory) : "ALL";
  const byline = [lot.author, lot.printPlace, lot.printYear].filter(Boolean).join(" · ");
  const formValue = {
    id: lot.id,
    lotNumber: lot.lotNumber,
    title: lot.title,
    subtitle: lot.subtitle,
    author: lot.author,
    printYear: lot.printYear,
    printPlace: lot.printPlace,
    shortDescription: lot.shortDescription,
    description: lot.description,
    internalNotes: lot.internalNotes,
    textFormat: readTextFormat(lot.textFormat),
    requirements: lot.item.requirements as never,
    textLock,
  };

  const pagerBtn = "h-9 gap-1 px-2.5";
  const bookNotes = (await listReviewNotes(user.organizationId, [lot.inventoryItemId])).get(lot.inventoryItemId) ?? [];

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: lot.catalog.auctionHouse.name, href: `/houses/${lot.catalog.auctionHouse.slug}` },
          { label: `קטלוג ${lot.catalog.number} · ${lot.catalog.name}`, href: `/catalogs/${lot.catalogId}` },
        ]}
        eyebrow={
          <span className="flex flex-wrap items-center gap-2">
            <HouseMark name={lot.catalog.auctionHouse.name} color={lot.catalog.auctionHouse.accentColor} />
            <span>
              פריט <span className="num font-semibold text-ink">{lot.lotNumber}</span>
            </span>
            <LotStatusBadge status={lot.status} />
            <CommercialStatusBadge status={lot.commercialStatus} />
            <ReviewNotesButton key={`notes-${lot.inventoryItemId}`} itemId={lot.inventoryItemId} initial={bookNotes} canAdd={canUser(user, "reviewNote.add")} canResolve={canUser(user, "reviewNote.resolve")} />
          </span>
        }
        title={lot.title}
        meta={
          <>
            <span data-testid="lot-consignor">
              מפקיד:{" "}
              {!lot.item.consignor ? (
                <span className="text-warn">ללא מפקיד</span>
              ) : can(user.role, "consignor.view") ? (
                <Link href={`/consignors/${lot.item.consignor.id}`} className="font-medium text-ink-2 hover:text-ink hover:underline">
                  {lot.item.consignor.name}
                </Link>
              ) : (
                <span className="font-medium text-ink-2">{lot.item.consignor.name}</span>
              )}
            </span>
            {lot.subtitle && <span>{lot.subtitle}</span>}
            {byline && <span>{byline}</span>}
            <span>
              <span className="num">{lot.photoCount}</span> תמונות
            </span>
            <Link href={`/inventory/${lot.inventoryItemId}`} className="inline-flex items-center gap-1 font-medium text-ink-2 hover:text-ink hover:underline">
              <Library className="size-3.5" />
              <span className="num font-mono">{lot.item.inventoryNumber}</span>
            </Link>
            {lot.item.currentLocation && (
              <span className="inline-flex items-center gap-1">
                <MapPin className="size-3.5" />
                <span>{locationLabel(lot.item.currentLocation)}</span>
              </span>
            )}
          </>
        }
        actions={
          <>
            {(prev || next) && (
            <div className="flex items-center rounded-md border border-rule-strong bg-paper shadow-card">
              <ButtonLink
                href={prev ? `/lots/${prev.id}` : "#"}
                variant="ghost"
                aria-disabled={!prev}
                className={cn(pagerBtn, "rounded-e-none", !prev && "pointer-events-none opacity-35")}
                title="פריט קודם"
                icon={<ChevronRight />}
              >
                <span className="num">{prev?.lotNumber ?? "—"}</span>
              </ButtonLink>
              <span className="h-5 w-px bg-rule" aria-hidden />
              <ButtonLink
                href={next ? `/lots/${next.id}` : "#"}
                variant="ghost"
                aria-disabled={!next}
                className={cn(pagerBtn, "rounded-s-none", !next && "pointer-events-none opacity-35")}
                title="פריט הבא"
              >
                <span className="num">{next?.lotNumber ?? "—"}</span>
                <ChevronLeft />
              </ButtonLink>
            </div>
            )}
            {/* the same AI button as the book page / the catalog table: disabled, with the reason, until photography is complete */}
            {can(user.role, "ai.settings") && <AiLabButton itemId={lot.inventoryItemId} />}
            {can(user.role, "ai.analyze") && lot.assignmentStatus === "ACTIVE" && (
              <AiAnalyzeButton
                itemId={lot.inventoryItemId}
                inventoryNumber={lot.item.inventoryNumber}
                initial={{ aiStatus: lot.item.aiStatus, hasAiResult: lot.item.aiCompletedAt !== null, aiError: lot.item.aiError, photoStatus: lot.item.photoStatus }}
                defaultApproverEmail={can(user.role, "ai.reanalyze.approve") ? user.email : undefined}
                showReason
              />
            )}
            <LotMenu lot={formValue} catalogId={lot.catalogId} canEdit={canEdit} canAudit={can(user.role, "audit.view")} />
            {canCapture && (
              <ButtonLink href={`/capture/${lot.id}${initialCategory !== "ALL" ? `?category=${initialCategory}` : ""}`} variant="capture" icon={<Camera />}>
                צילום
              </ButtonLink>
            )}
          </>
        }
      >
        <LotControls lotId={lot.id} status={lot.status} unmet={unmet} nextLotId={next?.id ?? null} canStatus={can(user.role, "lot.status")} />
        {lot.assignmentStatus === "ENDED" && (
          <p className="mt-4 rounded-lg bg-warn-soft px-4 py-2.5 text-[13px] text-warn" role="status">
            השיוך לקטלוג זה הסתיים ({fmt.date(lot.endedAt)}{lot.endReason ? ` · ${lot.endReason}` : ""}). הפרטים נשמרים כהיסטוריה; הספר עצמו מנוהל במסך{" "}
            <Link href={`/inventory/${lot.inventoryItemId}`} className="font-medium underline">
              המלאי
            </Link>
            .
          </p>
        )}
      </PageHeader>

      <div className="grid items-start gap-6 px-4 pb-10 lg:px-8 xl:grid-cols-[minmax(0,1fr)_300px] 2xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-6">
          <BookWorkspace
            user={user}
            detail={detail}
            ai={ai}
            showNotes={false}
            lotId={lot.id}
            gallery={
              <Gallery
                lot={{ id: lot.id, lotNumber: lot.lotNumber, catalogId: lot.catalogId, catalogNumber: lot.catalog.number, title: lot.title }}
                initialAssets={assets.map(toAssetDto)}
                initialCategory={initialCategory}
                progress={progress}
                siblings={siblings}
                userId={user.userId}
                perms={{
                  organize: can(user.role, "photo.organize"),
                  remove: can(user.role, "photo.delete"),
                  download: can(user.role, "photo.download"),
                  capture: canCapture,
                  mark: can(user.role, "lot.status"),
                }}
              />
            }
          />
        </div>

        <div className="space-y-4">
          {canUser(user, "bidspirit.view") && <BidspiritLotPanel lotId={lot.id} stamp={`${lot.updatedAt.getTime()}-${lot.item.updatedAt.getTime()}`} />}
          <LotPricePanel lotId={lot.id} price={lot.startingPrice?.toFixed(2) ?? null} version={lot.priceVersion} canEdit={can(user.role, "lot.price.edit") && !(publishLock && !publishLock.open)} ended={lot.assignmentStatus === "ENDED"} canSuggest={canUser(user, "valuation.view")} />
          <SalePanel user={user} itemId={lot.inventoryItemId} lotId={lot.id} lotNumber={lot.lotNumber} commercialStatus={lot.commercialStatus} lotEnded={lot.assignmentStatus === "ENDED"} />
          <LotDetails lot={formValue} catalogId={lot.catalogId} canEdit={canEdit} hideCatalogText />
          <LotNotes lotId={lot.id} initial={lot.internalNotes ?? ""} canEdit={canEdit} />
          <PhotographerNotes
            key={lot.inventoryItemId}
            itemId={lot.inventoryItemId}
            initialText={lot.item.photographerNotes ?? ""}
            initialRev={lot.item.photographerNotesRev === null ? null : Number(lot.item.photographerNotesRev)}
            canEdit={can(user.role, "photographerNotes.edit")}
            variant="panel"
            collapsible
          />
          <p className="px-1 text-[12.5px] text-muted">
            מפקיד:{" "}
            {lot.item.consignor ? (
              can(user.role, "consignor.view") ? (
                <Link href={`/consignors/${lot.item.consignor.id}`} className="font-medium text-ink-2 hover:underline">
                  {lot.item.consignor.name}
                </Link>
              ) : (
                <span className="font-medium text-ink-2">{lot.item.consignor.name}</span>
              )
            ) : (
              <span className="text-warn">ללא מפקיד (ספר ישן) — ניתן להשלים במסך המלאי</span>
            )}
          </p>
          {lot.photoCount > 0 && <LotGalleryPanel lotId={lot.id} canEdit={can(user.role, "catalogPrep.edit") && lot.assignmentStatus === "ACTIVE"} />}
          {lot.photoCount > 0 && <LotDisplayPanel lotId={lot.id} canEdit={canEdit} />}
          <BookHistory detail={detail} />
          <p className="px-1 text-[12px] leading-relaxed text-faint">
            נוצר {fmt.dateTime(lot.createdAt)} · עודכן {fmt.dateTime(lot.updatedAt)}
            {lot.completedAt && <> · הושלם {fmt.dateTime(lot.completedAt)}</>}
          </p>
        </div>
      </div>
    </>
  );
}
