"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ImageOff, Maximize2 } from "lucide-react";
import { ImageViewer, type ViewerItem } from "@/components/image-viewer";
import { cn } from "@/lib/cn";

type Photo = { id: string; rotation: number; thumbUrl: string; previewUrl: string };

/*
 * The book's photos in the consignor portal: ALL of them, large, in the order and rotation set in the system, each at its
 * own proportions (nothing is cropped - a tall page stays tall, a wide spread stays wide). View only: no upload, delete,
 * reorder, rotate or download, and nothing of the internal gallery's management or API (the images come from the portal's
 * own photo route). A click opens the same full-screen viewer the studio uses: zoom, pan, previous / next, Esc.
 * Images load lazily, the first ones eagerly.
 */

/** one photo at its natural proportions; a turned photo (90 / 270) swaps width and height without cropping */
function Tile({ photo, index, title, eager, onOpen }: { photo: Photo; index: number; title: string; eager: boolean; onOpen: () => void }) {
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const img = useRef<HTMLImageElement>(null);
  // an image that finished loading before the page was interactive never fires onLoad in React: read its size once here
  useEffect(() => {
    const el = img.current;
    if (el?.complete && el.naturalWidth) setDims({ w: el.naturalWidth, h: el.naturalHeight });
  }, []);
  const turned = Math.abs(photo.rotation % 180) === 90;
  // the width : height of what the person SEES (4 : 3 until the image says otherwise)
  const ratio = dims ? (turned ? dims.h / dims.w : dims.w / dims.h) : 4 / 3;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`הגדלת תמונה ${index + 1}`}
      data-testid="portal-photo"
      className="group relative block w-full overflow-hidden rounded-lg border border-rule bg-stone-2 shadow-card transition-shadow hover:shadow-pop focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
      style={{ aspectRatio: String(ratio) }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        ref={img}
        src={photo.previewUrl}
        alt={`${title} - תמונה ${index + 1}`}
        loading={eager ? "eager" : "lazy"}
        decoding="async"
        onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        className={turned ? "absolute max-w-none" : "size-full object-contain"}
        style={
          turned
            ? { left: "50%", top: "50%", width: `${100 / ratio}%`, height: "auto", transform: `translate(-50%, -50%) rotate(${photo.rotation}deg)` }
            : photo.rotation
              ? { transform: `rotate(${photo.rotation}deg)` }
              : undefined
        }
      />
      <span className="num absolute bottom-2 end-2 rounded-full bg-ink/70 px-2 py-0.5 text-[11.5px] text-white">{index + 1}</span>
      <span className="absolute start-2 top-2 flex size-8 items-center justify-center rounded-full bg-paper/90 opacity-0 shadow-card transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden>
        <Maximize2 className="size-4" />
      </span>
    </button>
  );
}

export function PortalGallery({ photos, title }: { photos: Photo[]; title: string }) {
  const [viewer, setViewer] = useState<number | null>(null);
  const items = useMemo<ViewerItem[]>(
    () => photos.map((p, i) => ({ key: p.id, title: `${title} · תמונה ${i + 1} מתוך ${photos.length}`, src: p.previewUrl, rotation: p.rotation, download: null })),
    [photos, title],
  );

  if (!photos.length)
    return (
      <div className="card flex min-h-40 w-full flex-col items-center justify-center gap-2 text-faint" data-empty-gallery="1">
        <ImageOff className="size-8" />
        <span className="text-[13px]">עדיין אין תמונות לספר</span>
      </div>
    );

  return (
    <section aria-label="תמונות הספר" data-testid="portal-gallery" data-count={photos.length}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold">תמונות הספר</h2>
        <span className="text-[12.5px] text-muted">
          <span className="num">{photos.length}</span> {photos.length === 1 ? "תמונה" : "תמונות"} · לחיצה על תמונה מגדילה אותה
        </span>
      </div>
      <ul className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
        {photos.map((p, i) => (
          <li key={p.id} className={cn(i === 0 && photos.length > 2 && "sm:col-span-2")}>
            <Tile photo={p} index={i} title={title} eager={i < 3} onOpen={() => setViewer(i)} />
          </li>
        ))}
      </ul>
      {viewer !== null && <ImageViewer items={items} index={Math.min(viewer, items.length - 1)} onIndex={setViewer} onClose={() => setViewer(null)} />}
    </section>
  );
}
