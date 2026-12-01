import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { requirePortalPage } from "@/server/auth/principal";
import { AppError } from "@/server/errors";
import { getMyBook } from "@/server/services/consignor-portal";
import { PortalGallery } from "@/components/portal/portal-gallery";
import { OfficialText, PortalBookEditor, PortalHistory } from "@/components/portal/portal-book-editor";

export const metadata = { title: "ספר" };

/** One of the consignor's books: photos, the bibliographic name (read only) and the catalog headline / description to correct. */
export default async function PortalBookPage({ params }: { params: Promise<{ itemId: string }> }) {
  const p = await requirePortalPage();
  const { itemId } = await params;
  // any other book - another consignor's, a deleted one, a bad id - is simply "not found"
  const data = await getMyBook(p, itemId).catch((e) => (e instanceof AppError && e.code === "NOT_FOUND" ? null : Promise.reject(e)));
  if (!data) notFound();
  return (
    <div className="space-y-6">
      <div>
        <Link href="/portal" className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-ink">
          <ChevronRight className="size-4" /> הספרים שלי
        </Link>
        <h1 className="mt-2 text-[24px] font-semibold leading-tight tracking-[-0.02em]">{data.book.title}</h1>
        <p className="mt-1 text-[13.5px] text-muted">
          {data.book.byline && <>{data.book.byline} · </>}
          <span className="num font-mono">{data.book.inventoryNumber}</span>
          <span className="ms-2 text-faint">(שם הספר מוצג לעיון בלבד)</span>
        </p>
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div className="space-y-4 lg:sticky lg:top-24">
          <PortalGallery photos={data.photos} title={data.book.title} />
        </div>
        <div className="min-w-0 space-y-6">
          <PortalBookEditor key={`${data.open?.id ?? "edit"}-${data.draft?.revision ?? 0}-${data.officialVersion}`} data={data} />
          {data.open && <OfficialText text={data.official} />}
          <PortalHistory history={data.history} />
        </div>
      </div>
    </div>
  );
}
