import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { requirePortalPage } from "@/server/auth/principal";
import { AppError } from "@/server/errors";
import { getMyBook } from "@/server/services/consignor-portal";
import { SaleLine } from "@/components/portal/sale-line";
import { PortalPrice } from "@/components/portal/portal-price";
import { PortalLive } from "@/components/portal/portal-live";
import { PortalGallery } from "@/components/portal/portal-gallery";
import { OfficialText, PortalBookEditor, PortalHistory, PortalStatusBar } from "@/components/portal/portal-book-editor";

export const metadata = { title: "ספר" };

/**
 * One of the consignor's books, in the order of a catalog entry: back to the list, the book's name (large), the stock number
 * and basic details, how the text is managed and where the approval stands, ALL the photos (wide, large, zoomable), then
 * the catalog headline and description in full width, the save / approve actions, and the history. A clean, narrower
 * version of the internal book page: nothing internal (prices, sales, notes, warehouse, AI) and nobody else's books.
 */
export default async function PortalBookPage({ params }: { params: Promise<{ itemId: string }> }) {
  const p = await requirePortalPage();
  const { itemId } = await params;
  // any other book - another consignor's, a deleted one, a bad id - is simply "not found"
  const data = await getMyBook(p, itemId).catch((e) => (e instanceof AppError && e.code === "NOT_FOUND" ? null : Promise.reject(e)));
  if (!data) notFound();
  return (
    <div className="space-y-6">
      <PortalLive book={data.book.id} />
      <div>
        <Link href="/portal" className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-ink">
          <ChevronRight className="size-4" /> הספרים שלי
        </Link>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight tracking-[-0.02em] sm:text-[34px]" data-testid="portal-title">
          {data.book.title}
        </h1>
        <p className="mt-1.5 text-[14px] text-muted">
          <span className="num font-mono font-medium text-ink-2">{data.book.inventoryNumber}</span>
          {data.book.byline && <> · {data.book.byline}</>}
          <span className="ms-2 text-faint">(שם הספר מוצג לעיון בלבד)</span>
        </p>
      </div>

      {data.readOnly && (
        <p className="rounded-md border border-rule bg-stone-2 px-3 py-2 text-[13px] text-ink-2" role="status" data-testid="portal-read-only">
          החשבון שלכם הוא לצפייה בלבד: אפשר לראות את הספר, התמונות, הנוסח, המחיר וההיסטוריה, ואי אפשר לשנות דבר.
        </p>
      )}

      <div className="space-y-2">
        <SaleLine sale={data.sale} className="text-[13.5px]" />
        {data.sale.message && (
          <p className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-[#6b4105]" role="status" data-testid="portal-sale-lock">
            {data.sale.message}
          </p>
        )}
        {data.sale.kind === "unsold" && <p className="text-[13px] text-ink-2">הספר לא נמכר, ואפשר שוב לערוך אותו ולשנות את המחיר.</p>}
      </div>

      <PortalStatusBar data={data} />

      <PortalGallery photos={data.photos} title={data.book.title} />

      <div className="mx-auto w-full max-w-[1100px] space-y-6 lg:max-w-none">
        <PortalBookEditor key={data.open?.id ?? "edit"} data={data} />
        <PortalPrice bookId={data.book.id} data={data.price} />
        {data.open && <OfficialText text={data.official} />}
        <PortalHistory history={data.history} />
      </div>
    </div>
  );
}
