import type { ReactNode } from "react";
import type { UserPrincipal } from "@/server/auth/principal";
import { can, canUser } from "@/server/auth/permissions";
import type { getItemDetail } from "@/server/services/inventory";
import type { AiState } from "@/server/services/ai-analysis";
import { listReviewNotes, noteStamp } from "@/server/services/review-notes";
import { buildReviewSummary } from "@/server/services/review-summary";
import { AiActivity } from "@/components/ai/ai-activity";
import { AiResearchButton } from "@/components/ai/ai-research-section";
import { ItemReviewPanel } from "@/components/ai/item-review-panel";
import { ItemVersionsButton } from "@/components/inventory/item-versions-panel";
import { ReviewNotesPanel } from "@/components/review-notes/review-notes-panel";
import { PublishLockBar } from "@/components/publish-lock-bar";
import { PUBLISH_LOCK_MESSAGE, SOLD_LOCK_MESSAGE, publishLockOfBook } from "@/server/services/publish-lock";
import { englishSegments, serializeItemFormat } from "@/lib/rich-text";
import { formatUsd } from "@/lib/money";
import { fmt } from "@/i18n";
import { consignorStamp, itemConsignorChanges } from "@/server/services/consignor-changes";
import { photoReadiness } from "@/server/services/photo-readiness";
import { CATALOG_MANAGED_MESSAGE, isConsignorManaged } from "@/server/services/catalog-ownership";
import { db } from "@/server/db";
import { ConsignorChangesBanner, ConsignorChangesPanel } from "@/components/consignor-changes/consignor-changes-panel";
import { CatalogPrepButton } from "@/components/ai2/catalog-prep";
import { BookMedia } from "@/components/ai2/book-media";

type Detail = NonNullable<Awaited<ReturnType<typeof getItemDetail>>>;

/**
 * THE editing environment of one book - the same component on the book's page in the inventory and on its lot page in the
 * catalog (and, per book, on a combined lot's page): live AI state, the photos (passed in: each page has its own gallery),
 * "הערות לבדיקה", and the catalog content with its editor / AI addition / review / approval; the research with its sources
 * and the version history open from the top of the catalog content.
 * Everything is read from the book (InventoryItem) - one source of truth - so both places always show the same data, and
 * the shared poll (AiActivity) keeps every open copy current without a reload.
 */
export async function BookWorkspace({
  user,
  detail,
  ai,
  gallery,
  beforePanel,
  showNotes = true,
  bookLabel,
  lotId,
}: {
  user: UserPrincipal;
  detail: Detail;
  ai: AiState;
  /** the page's photo gallery (shown between the live AI state and the notes) */
  gallery?: ReactNode;
  /** content between the notes and the catalog panel (the lot page's "dedicated text" explanation) */
  beforePanel?: ReactNode;
  /** a combined lot shows every book's notes together, above (see CombinedLotView) */
  showNotes?: boolean;
  /** a combined lot: which book this is ("ITM-000184 · שם הספר") */
  bookLabel?: string;
  /** the lot page: the "תמונת שער" tab shows and edits the cover this lot publishes */
  lotId?: string;
}) {
  const { item } = detail;
  const [notes, stamp, summary, consignorChanges, approveGate, managed, approver, consignorDraft, consignorLive, publishLock] = await Promise.all([
    listReviewNotes(user.organizationId, [item.id]),
    noteStamp(user.organizationId, item.id),
    buildReviewSummary(detail),
    canUser(user, "consignorChange.view") ? itemConsignorChanges(user, item.id) : Promise.resolve(null),
    // "לא ניתן לאשר את פרטי הספר לפני השלמת הצילום": the approve button explains itself (the server enforces it)
    photoReadiness(item.id, db, { action: "approve" }),
    // "ניהול עצמאי של תוכן קטלוגי": who may edit the headline / description, and the state to show
    isConsignorManaged(user.organizationId, item.consignorId),
    item.approvedById && item.reviewStatus === "APPROVED" ? db.user.findUnique({ where: { id: item.approvedById }, select: { role: true } }) : Promise.resolve(null),
    item.consignorId ? db.consignorEditDraft.count({ where: { inventoryItemId: item.id, consignorId: item.consignorId } }) : Promise.resolve(0),
    consignorStamp(user.organizationId, item.id),
    // "הקטלוג פורסם": locked for everybody until a manager opens it
    publishLockOfBook(user, item.id),
  ]);
  const canEdit = can(user.role, "inventory.edit");
  const openNotes = (notes.get(item.id) ?? []).filter((n) => n.status === "OPEN").length;
  const pendingChange = consignorChanges?.open ?? null;
  return (
    <>
      {/* "המפקיד הציע שינויים": at the top of the page, linking to the panel (open and prominent below the photos) */}
      {pendingChange && <ConsignorChangesBanner status={pendingChange.status} consignor={pendingChange.consignor.name} bookLabel={bookLabel} />}
      <AiActivity bookLabel={bookLabel} itemId={item.id} initial={{ aiStatus: ai.aiStatus, aiError: ai.aiError, detailsVersion: item.detailsVersion, photoStatus: item.photoStatus, reviewStatus: item.reviewStatus, consignor: consignorLive, notes: stamp, activity: ai.activity }} currentUserId={user.userId} />
      {publishLock && <PublishLockBar {...publishLock} bookLabel={bookLabel} />}
      {/* source photos, close-ups, catalog pictures and the cover - one place */}
      <BookMedia key={`media-${item.id}`} itemId={item.id} source={gallery} lotId={lotId} canEditCover={can(user.role, "catalogPrep.edit")} stamp={`${item.detailsVersion}-${item.aiStatus}-${item.reviewStatus}-${item.photoCount}`} />
      {pendingChange && consignorChanges && <ConsignorChangesPanel itemId={item.id} data={consignorChanges} bookLabel={bookLabel} />}
      {item.ownerPriceAt && (
        <p className="rounded-md border border-info/30 bg-info-soft px-4 py-3 text-[13px]" data-testid="owner-price" role="status">
          <b>מחיר פתיחה שהמפקיד הגדיר{bookLabel ? ` (${bookLabel})` : ""}:</b> <span className="num">{formatUsd(item.ownerPrice?.toFixed(2) ?? null, "ביקש ללא מחיר")}</span>
          <span className="text-muted"> · {fmt.dateTime(item.ownerPriceAt)} · יועבר לפריט בקטלוג בעת השיבוץ.</span>
        </p>
      )}
      {showNotes && <ReviewNotesPanel itemId={item.id} initial={notes.get(item.id) ?? []} canAdd={canUser(user, "reviewNote.add")} canResolve={canUser(user, "reviewNote.resolve")} bookLabel={bookLabel} />}
      {beforePanel}
      <ItemReviewPanel
        key={item.id}
        itemId={item.id}
        headerActions={
          <>
            {/* highlight, categories, tags and the estimate */}
            <CatalogPrepButton key={`prep-${item.id}`} itemId={item.id} stamp={`${item.detailsVersion}-${item.aiStatus}-${item.reviewStatus}-${item.photoCount}`} bookLabel={bookLabel} />
            <AiResearchButton ai={ai} />
            {/* every change and every approval, viewed beside the current details before anything is brought back */}
            <ItemVersionsButton itemId={item.id} detailsVersion={item.detailsVersion} canRestore={canEdit} bookLabel={bookLabel} />
          </>
        }
        values={{
          itemType: item.itemType,
          title: item.title,
          subtitle: item.subtitle,
          author: item.author,
          printPlace: item.printPlace,
          printYear: item.printYear,
          publisher: item.publisher,
          edition: item.edition,
          extent: item.extent,
          bibliographicNotes: item.bibliographicNotes,
          conditionNotes: item.conditionNotes,
          catalogHeadline: item.catalogHeadline,
          catalogDescription: item.catalogDescription,
          textFormat: serializeItemFormat(item.textFormat),
          internalNotes: item.internalNotes,
          heightMm: item.heightMm === null ? null : String(item.heightMm),
          widthMm: item.widthMm === null ? null : String(item.widthMm),
          depthMm: item.depthMm === null ? null : String(item.depthMm),
          sizeCategory: item.sizeCategory,
          barcode: item.barcode !== item.inventoryNumber ? item.barcode : null,
          consignorId: item.consignor?.id ?? null,
        }}
        english={{ title: item.headlineEn ?? "", description: item.descriptionEn ?? "", format: englishSegments(item.descriptionEnFormat) }}
        inventoryNumber={item.inventoryNumber}
        consignor={item.consignor ? { id: item.consignor.id, name: item.consignor.name } : null}
        summary={summary}
        detailsVersion={item.detailsVersion}
        ai={ai}
        canEdit={canEdit}
        canReview={canUser(user, "item.review")}
        canApprove={canUser(user, "item.review.approve")}
        canRestore={can(user.role, "ai.restore")}
        canRewrite={canEdit && can(user.role, "ai.analyze") && ai.available}
        canApply={can(user.role, "ai.apply")}
        openNotes={openNotes}
        approveBlock={approveGate.reason}
        catalogLock={publishLock?.sold ? SOLD_LOCK_MESSAGE : publishLock && !publishLock.open ? PUBLISH_LOCK_MESSAGE : managed && user.role !== "ADMIN" ? CATALOG_MANAGED_MESSAGE : null}
        consignorManaged={managed ? { state: item.reviewStatus !== "APPROVED" ? "pending" : approver?.role === "CONSIGNOR" ? "approved_by_consignor" : "approved", draftPending: consignorDraft > 0 } : null}
      />
      {/* no proposal waiting: only a small, collapsed history (nothing at all for a book a consignor never touched) */}
      {!pendingChange && consignorChanges && <ConsignorChangesPanel itemId={item.id} data={consignorChanges} bookLabel={bookLabel} />}
    </>
  );
}
