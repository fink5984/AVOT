"use client";

import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ImageOff, X } from "lucide-react";
import { cn } from "@/lib/cn";

type Photo = { id: string; rotation: number; thumbUrl: string; previewUrl: string };

/** The book's photos as they are stored (view only: no upload, delete or reorder). Large image, thumbnails, full screen. */
export function PortalGallery({ photos, title }: { photos: Photo[]; title: string }) {
  const [at, setAt] = useState(0);
  const [zoom, setZoom] = useState(false);
  const cur = photos[at];
  const go = (d: number) => setAt((i) => (i + d + photos.length) % photos.length);

  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoom(false);
      if (e.key === "ArrowLeft") go(1);
      if (e.key === "ArrowRight") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!cur)
    return (
      <div className="card flex aspect-[4/3] flex-col items-center justify-center gap-2 text-faint">
        <ImageOff className="size-8" />
        <span className="text-[13px]">עדיין אין תמונות לספר</span>
      </div>
    );
  const rot = (p: Photo) => (p.rotation ? { transform: `rotate(${p.rotation}deg)` } : undefined);
  return (
    <div className="space-y-3" data-testid="portal-gallery">
      <div className="card relative flex aspect-[4/3] items-center justify-center overflow-hidden bg-stone-2">
        <button type="button" className="flex size-full items-center justify-center" onClick={() => setZoom(true)} aria-label="הגדלת התמונה">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={cur.previewUrl} alt={`${title} - תמונה ${at + 1} מתוך ${photos.length}`} className="max-h-full max-w-full object-contain" style={rot(cur)} />
        </button>
        {photos.length > 1 && (
          <>
            <button type="button" onClick={() => go(-1)} className="absolute start-2 top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-paper/90 shadow-card hover:bg-paper" aria-label="התמונה הקודמת">
              <ChevronRight className="size-5" />
            </button>
            <button type="button" onClick={() => go(1)} className="absolute end-2 top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-paper/90 shadow-card hover:bg-paper" aria-label="התמונה הבאה">
              <ChevronLeft className="size-5" />
            </button>
            <span className="num absolute bottom-2 end-2 rounded-full bg-ink/70 px-2 py-0.5 text-[11.5px] text-white">
              {at + 1}/{photos.length}
            </span>
          </>
        )}
      </div>
      {photos.length > 1 && (
        <ul className="flex gap-2 overflow-x-auto pb-1" aria-label="תמונות הספר">
          {photos.map((p, i) => (
            <li key={p.id} className="shrink-0">
              <button
                type="button"
                onClick={() => setAt(i)}
                aria-label={`תמונה ${i + 1}`}
                aria-current={i === at || undefined}
                className={cn("flex size-16 items-center justify-center overflow-hidden rounded-md border bg-stone-2", i === at ? "border-ink ring-2 ring-ink/15" : "border-rule hover:border-rule-strong")}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={p.thumbUrl} alt="" loading="lazy" className="max-h-full max-w-full object-contain" style={rot(p)} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {zoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/90 p-4" role="dialog" aria-modal aria-label="תמונה מוגדלת" onClick={() => setZoom(false)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={cur.previewUrl} alt="" className="max-h-full max-w-full object-contain" style={rot(cur)} onClick={(e) => e.stopPropagation()} />
          <button type="button" className="absolute end-4 top-4 flex size-10 items-center justify-center rounded-full bg-paper/90" onClick={() => setZoom(false)} aria-label="סגירה">
            <X className="size-5" />
          </button>
        </div>
      )}
    </div>
  );
}
