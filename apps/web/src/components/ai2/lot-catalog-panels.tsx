"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { DesignView } from "@/server/services/designs";
import { DesignStudio } from "./design-studio";

/* The catalog side of the AI preparation on a lot: what the lot publishes, and its own cover. */

interface Effective {
  source: "lot" | "book" | "all";
  pictures: { type: "photo" | "crop"; assetId: string; cropId: string | null; isMain: boolean }[];
}

export function LotGalleryPanel({ lotId, canEdit }: { lotId: string; canEdit: boolean }) {
  const toast = useToast();
  const [data, setData] = useState<Effective | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Effective>(`/api/lots/${lotId}/book-gallery`).then(setData), [lotId]);
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);
  if (!data || !data.pictures.length) return null;
  const copy = async () => {
    setBusy(true);
    try {
      setData(await api<Effective>(`/api/lots/${lotId}/book-gallery`, { method: "POST" }));
      toast.success("גלריית הספר הועתקה ללוט");
      window.location.reload();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="מה יפורסם בקטלוג">
      <div className="space-y-2 px-4 py-3" data-testid="lot-effective-gallery" data-source={data.source}>
        <p className="text-[12px] text-muted">
          <span className="num font-semibold text-ink">{data.pictures.length}</span> תמונות ·{" "}
          {data.source === "lot" ? "לפי הבחירות של הלוט" : data.source === "book" ? "לפי גלריית הספר" : "כל התמונות (לא הוגדרה גלריה)"}
        </p>
        <div className="flex flex-wrap gap-1">
          {data.pictures.slice(0, 18).map((p) => (
            <span key={`${p.assetId}-${p.cropId}`} className={cn("block size-10 overflow-hidden rounded bg-stone ring-1 ring-rule", p.isMain && "ring-2 ring-accent")}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={p.cropId ? `/api/crops/${p.cropId}/image?size=thumb` : `/api/assets/${p.assetId}/thumb`} alt="" className="size-full object-cover" loading="lazy" />
            </span>
          ))}
        </div>
        {canEdit && (
          <Button size="sm" variant="ghost" icon={<Copy />} loading={busy} onClick={copy}>
            העתקת גלריית הספר ללוט
          </Button>
        )}
      </div>
    </Panel>
  );
}

/** The cover this lot publishes (its own, or the book's when they share one), shown and edited in place. */
export function LotCover({ lotId, canEdit, label = "פריט בקטלוג", waiting }: { lotId: string; canEdit: boolean; label?: string; waiting?: string }) {
  const [view, setView] = useState<DesignView | null>(null);
  useEffect(() => {
    void api<DesignView>(`/api/lots/${lotId}/design`).then(setView).catch(() => undefined);
  }, [lotId]);
  return <div data-testid="lot-design">{view ? <DesignStudio url={`/api/lots/${lotId}/design`} initial={view} canEdit={canEdit} label={label} waiting={waiting} /> : <p className="text-[13px] text-muted">טוען...</p>}</div>;
}

export function LotDesignPanel({ lotId, canEdit, combined }: { lotId: string; canEdit: boolean; /** a lot of several books: open from the start */ combined?: boolean }) {
  const [open, setOpen] = useState(!!combined);
  const [view, setView] = useState<DesignView | null>(null);
  useEffect(() => {
    if (!open || view) return;
    void api<DesignView>(`/api/lots/${lotId}/design`).then(setView).catch(() => undefined);
  }, [open, view, lotId]);
  return (
    <section className="card overflow-hidden" data-testid="lot-design">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex min-h-12 w-full items-center justify-between gap-3 px-5 py-2.5 text-start" aria-expanded={open}>
        <h2 className="text-[14px] font-semibold">{combined ? "תמונת שער ללוט" : "תמונת שער לקטלוג"}</h2>
        <ChevronDown className={cn("size-4 text-muted transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && <div className="border-t border-rule px-5 py-4">{view ? <DesignStudio url={`/api/lots/${lotId}/design`} initial={view} canEdit={canEdit} label={combined ? "לוט" : "פריט בקטלוג"} waiting={combined ? "תמונת השער של הלוט תיווצר אחרי אישור פרטי הלוט." : undefined} /> : <p className="text-[13px] text-muted">טוען...</p>}</div>}
    </section>
  );
}
