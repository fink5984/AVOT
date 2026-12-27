import Link from "next/link";
import { Camera, ChevronLeft, ChevronRight, Layers } from "lucide-react";
import { requirePageUser } from "@/server/auth/principal";
import { can, canUser } from "@/server/auth/permissions";
import { getItemDetail, itemProgress } from "@/server/services/inventory";
import { getAiState } from "@/server/services/ai-analysis";
import { listReviewNotes, noteStamp } from "@/server/services/review-notes";
import { AiActivity } from "@/components/ai/ai-activity";
import { BookWorkspace } from "@/components/inventory/book-workspace";
import { BookHistory } from "@/components/inventory/book-history";
import { db } from "@/server/db";
import { listAssets, listCombinedLotAssets } from "@/server/services/assets";
import { Gallery } from "../gallery/gallery-client";
import { BookFacts } from "@/components/inventory/book-facts";
import { PhotographerNotes } from "@/components/photographer-notes";
import { AiAnalyzeButton } from "@/components/ai/ai-button";
import { toAssetDto } from "@/server/services/asset-dto";
import { getLotComposition } from "@/server/services/lot-members";
import { locationInclude, locationLabel } from "@/server/services/location-label";
import { ButtonLink } from "@/components/ui/button";
import { Badge, CommercialStatusBadge, LotStatusBadge, ReviewStatusBadge } from "@/components/ui/badge";
import { HouseMark } from "@/components/house-mark";
import { PageHeader, Panel } from "@/components/ui/misc";
import { fmt } from "@/i18n";
import { cn } from "@/lib/cn";
import { LotMenu, LotNotes } from "../lot-client";
import { BooksPanel, type LotBook } from "./books-panel";
import { CombinedGallery, type GalleryAsset } from "./combined-gallery";
import { englishSegments, readTextFormat } from "@/lib/rich-text";
import { PublishLockBar } from "@/components/publish-lock-bar";
import { PUBLISH_LOCK_MESSAGE, SOLD_LOCK_MESSAGE, publishLockOfLot } from "@/server/services/publish-lock";
import { LotTextPanel } from "./lot-text";
import { LotMedia } from "./lot-media";
import { lotApprovalBlock } from "@/server/services/lot-approval";
import { isLotTextApproved, lotTextHash } from "@/server/services/lot-approval-state";
import { itemCrops } from "@/server/services/crops";
import { effectiveLotGallery, getItemGallery } from "@/server/services/gallery";
import { CATALOG_MANAGED_MESSAGE, isConsignorManaged } from "@/server/services/catalog-ownership";
import { FulfilmentCard } from "./fulfilment-card";
import { LotPricePanel } from "@/components/lot-price-panel";
import { BidspiritLotPanel } from "@/components/bidspirit/lot-panel";
import { LotDesignPanel } from "@/components/ai2/lot-catalog-panels";
import { SalePanel } from "@/components/sales/sale-panel";

const EVENT_LABEL: Record<string, string> = { MERGE: "איחוד ללוט", ADD: "הוספת ספרים", REMOVE: "הסרת ספר", DISSOLVE: "פירוק הלוט", REORDER: "שינוי סדר הספרים" };

type Lot = NonNullable<Awaited<ReturnType<typeof loadLot>>>;
async function loadLot(lotId: string, orgId: string) {
  return db.lot.findFirst({ where: { id: lotId, organizationId: orgId }, include: { catalog: { include: { auctionHouse: true } } } });
}
export type CombinedLot = Lot;

function LotTab({ href, active, title, children }: { href: string; active: boolean; title?: string; children: React.ReactNode }) {
  return (
    <Link href={href} replace scroll={false} title={title} aria-current={active ? "page" : undefined} className={cn("relative flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap px-3 text-[13.5px]", active ? "font-semibold text-ink after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-full after:bg-ink" : "text-muted hover:text-ink")}>
      {children}
    </Link>
  );
}

/**
 * The lot page of a COMBINED lot (several books sold as one). A tab for the lot itself, built like a book's: its pictures
 * (source, close-ups, catalog, cover), then its title and description with the AI and the approval, then its books. And a
 * tab for every book, showing that book as the inventory does.
 */
export async function CombinedLotView({ lot, user, selectedBook }: { lot: Lot; user: Awaited<ReturnType<typeof requirePageUser>>; selectedBook?: string }) {
  const [composition, gallery, prev, next] = await Promise.all([
    getLotComposition(lot.id),
    listCombinedLotAssets(user.organizationId, lot),
    db.lot.findFirst({ where: { catalogId: lot.catalogId, mergedIntoLotId: null, lotNumber: { lt: lot.lotNumber } }, orderBy: { lotNumber: "desc" }, select: { id: true, lotNumber: true } }),
    db.lot.findFirst({ where: { catalogId: lot.catalogId, mergedIntoLotId: null, lotNumber: { gt: lot.lotNumber } }, orderBy: { lotNumber: "asc" }, select: { id: true, lotNumber: true } }),
  ]);
  const itemIds = composition.members.map((m) => m.inventoryItemId);
  const [items, consignor, actors] = await Promise.all([
    db.inventoryItem.findMany({ where: { id: { in: itemIds } }, include: { currentLocation: { include: locationInclude } } }),
    db.consignor.findFirst({ where: { id: composition.members[0]?.item.consignorId ?? undefined, organizationId: user.organizationId }, select: { id: true, name: true } }),
    db.user.findMany({ where: { id: { in: composition.history.map((h) => h.userId).filter((x): x is string => !!x) } }, select: { id: true, name: true } }),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const actorName = new Map(actors.map((a) => [a.id, a.name]));
  const books: LotBook[] = composition.members.map((m) => {
    const i = itemById.get(m.inventoryItemId)!;
    return {
      itemId: i.id,
      inventoryNumber: i.inventoryNumber,
      title: i.title,
      author: i.author,
      thumbAssetId: i.primaryAssetId,
      reviewStatus: i.reviewStatus,
      physicalStatus: i.physicalStatus,
      locationLabel: i.currentLocation ? locationLabel(i.currentLocation) : null,
      photoCount: i.photoCount,
      ai: { aiStatus: i.aiStatus, hasAiResult: i.aiCompletedAt !== null, aiError: i.aiError, photoStatus: i.photoStatus },
    };
  });
  // the lot's own tab, or (?book=) the tab of one book with everything that belongs to that book only
  const current = books.find((b) => b.itemId === selectedBook) ?? null;
  const [notesByBook, stamps, published, detail, ai, bookAssets, bookProgress] = await Promise.all([
    listReviewNotes(user.organizationId, books.map((b) => b.itemId)),
    Promise.all(books.map((b) => noteStamp(user.organizationId, b.itemId))),
    effectiveLotGallery(lot.id),
    current ? getItemDetail(user, current.itemId) : null,
    current ? getAiState(user, current.itemId) : null,
    current ? listAssets(user.organizationId, current.itemId) : [],
    current ? itemProgress(current.itemId) : [],
  ]);
  const photos = gallery.map((a) => ({ ...toAssetDto(a), hidden: a.hidden, book: a.book })) as GalleryAsset[];
  const closeUps = published.pictures.flatMap((p) => (p.cropId ? [p.cropId] : []));
  // the lot's own tab: every book's close-ups, and the approval of the lot's details
  const bookPictures = current
    ? []
    : await Promise.all(books.map(async (b) => ({ itemId: b.itemId, title: b.title, crops: await itemCrops(user.organizationId, b.itemId), photos: (await getItemGallery(user.organizationId, b.itemId)).pictures })));
  const approved = isLotTextApproved(lot);
  const approvalHash = lotTextHash(lot);
  const approvalBlock = current || approved ? null : await lotApprovalBlock(lot.id);
  const approver = approved && lot.textApprovedById ? await db.user.findUnique({ where: { id: lot.textApprovedById }, select: { name: true } }) : null;
  const canAssign = can(user.role, "catalog.assign");
  const open = lot.assignmentStatus === "ACTIVE" && lot.commercialStatus === "ASSIGNED" && lot.catalog.status !== "ARCHIVED";
  const blockedReason = !open
    ? lot.catalog.status === "ARCHIVED"
      ? "הקטלוג בארכיון - לא ניתן לשנות את הרכב הלוט."
      : lot.assignmentStatus !== "ACTIVE"
        ? "השיוך לקטלוג הסתיים - הרכב הלוט נשמר כהיסטוריה ואינו ניתן לשינוי."
        : "הלוט כבר הוצע או נמכר - לא ניתן לשנות את הרכבו."
    : !canAssign
      ? "אין לך הרשאה לשנות את הרכב הלוט."
      : null;
  const canEdit = can(user.role, "lot.edit");
  // "ניהול עצמאי": the shared text of a combined lot of a self-managed consignor is read-only for everybody but an admin
  const managedLock = user.role !== "ADMIN" && (await isConsignorManaged(user.organizationId, composition.members[0]?.item.consignorId)) ? CATALOG_MANAGED_MESSAGE : null;
  const publishLock = await publishLockOfLot(user, composition.members[0]!.lotId);
  const textLock = publishLock?.sold ? SOLD_LOCK_MESSAGE : publishLock && !publishLock.open ? PUBLISH_LOCK_MESSAGE : managedLock;
  const canCapture = can(user.role, "photo.capture");
  const sold = lot.commercialStatus === "SOLD";
  const pagerBtn = "h-9 gap-1 px-2.5";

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
            <Badge tone="accent" dot={false}>
              <Layers className="size-3" aria-hidden /> לוט משולב · <span className="num">{books.length}</span> ספרים
            </Badge>
            <LotStatusBadge status={lot.status} />
            <CommercialStatusBadge status={lot.commercialStatus} />
          </span>
        }
        title={lot.title}
        meta={
          <>
            {consignor && (
              <span>
                מפקיד: <span className="font-medium text-ink-2">{consignor.name}</span>
              </span>
            )}
            <span>
              <span className="num">{lot.photoCount}</span> תמונות
            </span>
          </>
        }
        actions={
          <>
            {(prev || next) && (
              <div className="flex items-center rounded-md border border-rule-strong bg-paper shadow-card">
                <ButtonLink href={prev ? `/lots/${prev.id}` : "#"} variant="ghost" aria-disabled={!prev} className={cn(pagerBtn, "rounded-e-none", !prev && "pointer-events-none opacity-35")} title="פריט קודם" icon={<ChevronRight />}>
                  <span className="num">{prev?.lotNumber ?? "—"}</span>
                </ButtonLink>
                <span className="h-5 w-px bg-rule" aria-hidden />
                <ButtonLink href={next ? `/lots/${next.id}` : "#"} variant="ghost" aria-disabled={!next} className={cn(pagerBtn, "rounded-s-none", !next && "pointer-events-none opacity-35")} title="פריט הבא">
                  <span className="num">{next?.lotNumber ?? "—"}</span>
                  <ChevronLeft />
                </ButtonLink>
              </div>
            )}
            <LotMenu
              lot={{ id: lot.id, lotNumber: lot.lotNumber, title: lot.title, subtitle: null, author: null, printYear: null, printPlace: null, shortDescription: null, internalNotes: null, textLock }}
              catalogId={lot.catalogId}
              canEdit={false}
              canAudit={can(user.role, "audit.view")}
            />
          </>
        }
      >
        {lot.assignmentStatus === "ENDED" && (
          <p className="mt-4 rounded-lg bg-warn-soft px-4 py-2.5 text-[13px] text-warn" role="status">
            השיוך לקטלוג זה הסתיים ({fmt.date(lot.endedAt)}
            {lot.endReason ? ` · ${lot.endReason}` : ""}). הפרטים נשמרים כהיסטוריה.
          </p>
        )}
      </PageHeader>

      {/* a tab for the lot itself and one for every book: nothing of one book is mixed with another's */}
      <nav aria-label="הלוט והספרים שבו" className="scrollbar-none mx-4 mb-6 flex gap-1 overflow-x-auto border-b border-rule lg:mx-8" data-testid="combined-book-picker">
        <LotTab href={`/lots/${lot.id}`} active={!current}>
          <Layers className="size-3.5" aria-hidden /> הלוט
        </LotTab>
        {books.map((b, i) => {
          const openNotes = (notesByBook.get(b.itemId) ?? []).filter((n) => n.status === "OPEN").length;
          return (
            <LotTab key={b.itemId} href={`/lots/${lot.id}?book=${b.itemId}`} active={current?.itemId === b.itemId} title={b.title}>
              <span className="num">{i + 1}</span>
              <span className="max-w-44 truncate">{b.title}</span>
              {openNotes > 0 && (
                <span className="num rounded-full bg-warn-soft px-1.5 text-[11.5px] leading-5 text-warn" title="הערות לבדיקה">
                  {openNotes}
                </span>
              )}
            </LotTab>
          );
        })}
      </nav>

      {current && detail && ai ? (
        <div key={current.itemId} className="grid items-start gap-6 px-4 pb-10 lg:px-8 xl:grid-cols-[minmax(0,1fr)_340px]" data-testid="combined-book">
          <div className="min-w-0 space-y-6">
            <div className="flex flex-wrap items-center gap-2">
              <ReviewStatusBadge status={current.reviewStatus} />
              <span className="num font-mono text-[12px] text-muted">{current.inventoryNumber}</span>
              <span className="ms-auto flex flex-wrap items-center gap-2">
                <ButtonLink href={`/inventory/${current.itemId}`} variant="ghost" size="sm">
                  לדף הספר במלאי
                </ButtonLink>
                {can(user.role, "ai.analyze") && <AiAnalyzeButton itemId={current.itemId} inventoryNumber={current.inventoryNumber} initial={current.ai} />}
                {canCapture && (
                  <ButtonLink href={`/capture/${current.itemId}`} variant="capture" size="sm" icon={<Camera />}>
                    צילום
                  </ButtonLink>
                )}
              </span>
            </div>
            <BookWorkspace
              user={user}
              detail={detail}
              ai={ai}
              gallery={
                <Gallery
                  lot={{ id: detail.item.id, lotNumber: Number(detail.item.serial), catalogId: detail.item.id, catalogNumber: "INV", title: detail.item.title, name: detail.item.inventoryNumber }}
                  initialAssets={bookAssets.map(toAssetDto)}
                  initialCategory="ALL"
                  progress={bookProgress}
                  siblings={[]}
                  userId={user.userId}
                  perms={{ organize: can(user.role, "photo.organize"), remove: can(user.role, "photo.delete"), download: can(user.role, "photo.download"), capture: canCapture, mark: can(user.role, "lot.status") }}
                />
              }
            />
          </div>
          <div className="space-y-4">
            {canUser(user, "bidspirit.view") && <BidspiritLotPanel lotId={lot.id} stamp={`${lot.updatedAt.getTime()}`} />}
            <BookFacts user={user} detail={detail} />
            <PhotographerNotes
              itemId={detail.item.id}
              initialText={detail.item.photographerNotes ?? ""}
              initialRev={detail.item.photographerNotesRev === null ? null : Number(detail.item.photographerNotesRev)}
              canEdit={can(user.role, "photographerNotes.edit")}
              variant="panel"
              collapsible
            />
            <BookHistory detail={detail} />
          </div>
        </div>
      ) : (
        <div className="grid items-start gap-6 px-4 pb-10 lg:px-8 xl:grid-cols-[minmax(0,1fr)_340px]" data-testid="combined-lot">
          <div className="min-w-0 space-y-6">
            {/* an analysis of one of the books that is running, or ends, while the lot is open */}
            {books.map((b, i) => (
              <AiActivity key={b.itemId} bookLabel={b.inventoryNumber} itemId={b.itemId} currentUserId={user.userId} initial={{ aiStatus: b.ai.aiStatus, aiError: b.ai.aiError, detailsVersion: itemById.get(b.itemId)!.detailsVersion, photoStatus: b.ai.photoStatus, notes: stamps[i]!, activity: null }} />
            ))}
            <LotMedia
              key={`media-${lot.compositionVersion}`}
              lotId={lot.id}
              books={bookPictures}
              assets={photos}
              catalogCount={photos.filter((a) => !a.hidden).length + closeUps.length}
              canEdit={can(user.role, "catalogPrep.edit")}
              canDownload={can(user.role, "photo.download")}
              catalog={
                <CombinedGallery
                  key={`gallery-${lot.compositionVersion}-${gallery.length}`}
                  lotId={lot.id}
                  lotNumber={lot.lotNumber}
                  initial={photos}
                  books={books.map((b) => ({ itemId: b.itemId, title: b.title }))}
                  closeUps={closeUps}
                  canEdit={canEdit}
                  canDownload={can(user.role, "photo.download")}
                />
              }
              cover={<LotDesignPanel key={`design-${approvalHash}-${approved}`} lotId={lot.id} canEdit={can(user.role, "catalogPrep.edit")} combined />}
            />
            {publishLock && <PublishLockBar {...publishLock} />}
            <LotTextPanel
              lotId={lot.id}
              title={lot.title}
              english={{ title: lot.headlineEn ?? "", description: lot.descriptionEn ?? "", format: englishSegments(lot.descriptionEnFormat) }}
              description={lot.description}
              descriptionFormat={readTextFormat(lot.textFormat).description ?? null}
              canGenerate={can(user.role, "ai.analyze") && can(user.role, "ai.apply") && open && !textLock}
              initialNeedsUpdate={lot.descriptionNeedsUpdate}
              fromAi={!!lot.aiDescriptionRunId}
              canEdit={canEdit && !textLock}
              lockNote={textLock}
              canApprove={canUser(user, "item.review.approve") && !textLock && lot.assignmentStatus === "ACTIVE"}
              approved={approved}
              approvedNote={approved ? `אושר ב-${fmt.dateTime(lot.textApprovedAt!)}${approver ? ` על ידי ${approver.name}` : ""}. כל שינוי בטקסט או בספרים יבטל את האישור.` : null}
              hash={approvalHash}
              block={approvalBlock}
            />
            <BooksPanel lotId={lot.id} lotNumber={lot.lotNumber} books={books} canChange={open && canAssign} blockedReason={blockedReason} canCapture={canCapture} canAi={can(user.role, "ai.analyze")} />
          </div>
          <div className="space-y-4">
            {canUser(user, "bidspirit.view") && <BidspiritLotPanel lotId={lot.id} stamp={`${lot.updatedAt.getTime()}`} />}
            <LotPricePanel lotId={lot.id} price={lot.startingPrice?.toFixed(2) ?? null} version={lot.priceVersion} canEdit={can(user.role, "lot.price.edit") && !(publishLock && !publishLock.open)} ended={lot.assignmentStatus === "ENDED"} canSuggest={can(user.role, "valuation.view")} />
            <SalePanel user={user} itemId={lot.inventoryItemId} lotId={lot.id} lotNumber={lot.lotNumber} commercialStatus={lot.commercialStatus} lotEnded={lot.assignmentStatus === "ENDED"} />
            {sold && <FulfilmentCard lotId={lot.id} />}
            <LotNotes lotId={lot.id} initial={lot.internalNotes ?? ""} canEdit={canEdit} />
            <Panel title="היסטוריית הרכב הלוט">
              {composition.history.length === 0 ? (
                <p className="px-4 py-3 text-[12.5px] text-muted">אין שינויים בהרכב.</p>
              ) : (
                <ul className="divide-y divide-rule">
                  {composition.history.map((h) => (
                    <li key={h.id} className="px-4 py-2.5 text-[12.5px]">
                      <div className="flex flex-wrap items-center gap-x-2">
                        <span className="font-medium">{EVENT_LABEL[h.kind] ?? h.kind}</span>
                        <span className="text-muted">{fmt.dateTime(h.createdAt)}</span>
                        {h.userId && actorName.get(h.userId) && <span className="text-muted">· {actorName.get(h.userId)}</span>}
                      </div>
                      <div className="num text-muted">{(h.itemIds as string[]).length} ספרים</div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <p className="px-1 text-[12px] leading-relaxed text-faint">
              נוצר {fmt.dateTime(lot.createdAt)} · עודכן {fmt.dateTime(lot.updatedAt)}
            </p>
          </div>
        </div>
      )}
    </>
  );
}
