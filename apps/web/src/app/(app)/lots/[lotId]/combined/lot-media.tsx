"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Tabs } from "@/components/ui/tabs";
import { ImageViewer, assetViewerDetails, type ViewerItem } from "@/components/image-viewer";
import { CropsTab } from "@/components/ai2/crops-tab";
import { downloadOptions } from "@/lib/asset-versions";
import { PHOTO_CATEGORIES } from "@avot/shared";
import { t } from "@/i18n";
import type { CropDto } from "@/server/services/crops";
import type { ItemGalleryView } from "@/server/services/gallery";
import type { GalleryAsset } from "./combined-gallery";

type Tab = "source" | "crops" | "catalog" | "cover";

export interface LotMediaBook {
  itemId: string;
  title: string;
  crops: CropDto[];
  photos: ItemGalleryView["pictures"];
}

/** how many photos of a book are shown before "show all" */
const FIRST = 6;

/**
 * The pictures of a combined lot, in the same four places as a book's: the source photos (of every book, a few of each
 * until asked for more), the close-ups of all the books, what goes to the catalog, and the lot's own cover.
 */
export function LotMedia({
  lotId,
  books,
  assets,
  catalog,
  catalogCount,
  cover,
  canEdit,
  canDownload,
}: {
  lotId: string;
  books: LotMediaBook[];
  /** every photo of every book */
  assets: GalleryAsset[];
  catalog: ReactNode;
  catalogCount: number;
  cover: ReactNode;
  canEdit: boolean;
  canDownload: boolean;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("source");
  const [all, setAll] = useState<Set<string>>(new Set());
  const [viewer, setViewer] = useState<{ itemId: string; index: number } | null>(null);
  const order = (a: GalleryAsset) => PHOTO_CATEGORIES.indexOf(a.category);
  const of = (itemId: string) => assets.filter((a) => a.book?.id === itemId).sort((a, b) => order(a) - order(b));
  const viewerItems: ViewerItem[] = viewer
    ? of(viewer.itemId).map((a) => ({
        key: a.id,
        title: `${a.book?.inventoryNumber ?? ""} · ${t.category[a.category]}`,
        src: a.previewUrl ?? a.thumbUrl,
        fullSrc: a.processedUrl,
        originalSrc: `/api/assets/${a.id}/original`,
        download: canDownload ? downloadOptions(a) : null,
        hasProcessed: !!a.processed,
        rotation: a.rotation,
        ...assetViewerDetails(a),
      }))
    : [];
  const heading = (b: LotMediaBook, i: number) => (
    <h3 className="text-[13px] font-semibold">
      <Link href={`/lots/${lotId}?book=${b.itemId}`} scroll={false} className="hover:underline">
        ספר <span className="num">{i + 1}</span> · {b.title}
      </Link>
    </h3>
  );

  return (
    <section className="space-y-3" data-testid="lot-media">
      <Tabs
        label="תמונות הלוט"
        value={tab}
        onChange={setTab}
        items={[
          { value: "source", label: "תמונות מקור", count: assets.length },
          { value: "crops", label: "תקריבים", count: books.reduce((n, b) => n + b.crops.length, 0) },
          { value: "catalog", label: "תמונות לקטלוג", count: catalogCount },
          { value: "cover", label: "תמונת שער" },
        ]}
      />
      {/* all kept mounted: what was chosen or opened in one survives a look at another */}
      <div hidden={tab !== "source"} className="card divide-y divide-rule">
        {books.map((b, i) => {
          const list = of(b.itemId);
          const open = all.has(b.itemId);
          return (
            <div key={b.itemId} className="space-y-2 px-5 py-4">
              {heading(b, i)}
              {list.length === 0 ? (
                <p className="text-[12.5px] text-muted">אין תמונות.</p>
              ) : (
                <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
                  {(open ? list : list.slice(0, FIRST)).map((a, n) => (
                    <li key={a.id}>
                      <button type="button" onClick={() => setViewer({ itemId: b.itemId, index: n })} aria-label={`צפייה בתמונה: ${t.category[a.category]}`} className="block aspect-[4/3] w-full overflow-hidden rounded-md bg-stone ring-1 ring-rule hover:ring-rule-strong">
                        {a.thumbUrl && <img src={a.thumbUrl} alt="" loading="lazy" className="size-full object-contain" style={{ transform: `rotate(${a.rotation}deg)` }} />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {list.length > FIRST && (
                <button
                  type="button"
                  className="text-[12.5px] text-muted underline"
                  aria-expanded={open}
                  onClick={() =>
                    setAll((s) => {
                      const next = new Set(s);
                      if (open) next.delete(b.itemId);
                      else next.add(b.itemId);
                      return next;
                    })
                  }
                >
                  {open ? "הצגת פחות" : `הצגת כל ${list.length} התמונות`}
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div hidden={tab !== "crops"} className="card divide-y divide-rule">
        {books.map((b, i) => (
          <div key={b.itemId} className="space-y-2 px-5 py-4">
            {heading(b, i)}
            <CropsTab itemId={b.itemId} crops={b.crops} photos={b.photos} canEdit={canEdit} onChanged={() => router.refresh()} />
          </div>
        ))}
      </div>
      <div hidden={tab !== "catalog"}>{catalog}</div>
      <div hidden={tab !== "cover"}>{cover}</div>
      {viewer && viewerItems.length > 0 && <ImageViewer items={viewerItems} index={Math.min(viewer.index, viewerItems.length - 1)} onIndex={(index) => setViewer({ ...viewer, index })} onClose={() => setViewer(null)} />}
    </section>
  );
}
