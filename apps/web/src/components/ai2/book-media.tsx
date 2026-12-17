"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Tabs } from "@/components/ui/tabs";
import { api, errorMessage } from "@/lib/api";
import type { CatalogPrep } from "@/server/services/catalog-prep";
import { CropsTab } from "./crops-tab";
import { DesignStudio } from "./design-studio";
import { GalleryTab } from "./gallery-tab";
import { LotCover, LotDesignPanel } from "./lot-catalog-panels";

/*
 * The pictures of one book, in one place at the top of its screen: the photographs, the close-ups, what goes to the
 * catalog, and the designed cover. Without the preparation data (the engine is off and the book was never prepared) the
 * photo gallery stands alone, as before.
 */

type Tab = "source" | "crops" | "catalog" | "cover";

export function BookMedia({ itemId, source, stamp, lotId, canEditCover = false }: { itemId: string; /** the page's photo gallery */ source?: ReactNode; /** the lot page: the cover tab is the lot's cover */ lotId?: string; canEditCover?: boolean; /** changes when the page's data changed: reload */ stamp: string }) {
  const [data, setData] = useState<CatalogPrep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(source ? "source" : "catalog");

  const load = useCallback(async () => {
    try {
      setData(await api<CatalogPrep>(`/api/inventory/${itemId}/prep`));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [itemId]);
  useEffect(() => {
    void load();
  }, [load, stamp]);

  // while something is still being prepared look again
  // (a finished analysis keeps writing its gallery, close-ups and cover for a moment)
  const preparing = !!data && (data.aiActive || (data.run?.pipeline === true && data.run.status === "COMPLETED" && !!data.run.progress && !["done", "partial"].includes(data.run.progress.stage)));
  const busy = preparing || (!!data && (data.finalize?.status === "PENDING" || data.design.design?.status === "PENDING"));
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 4000);
    return () => clearInterval(timer);
  }, [busy, load]);

  // without the tabs the lot's cover still has its own place
  if (!data || (!data.pipelineEnabled && !data.prepared)) return <>{source}{!data && error && <p className="text-[12.5px] text-muted">{error}</p>}{data && lotId && <LotDesignPanel lotId={lotId} canEdit={canEditCover} />}</>;

  const chosen = data.gallery.pictures.filter((p) => p.selected).length;
  return (
    <section className="space-y-3" data-testid="book-media">
      <Tabs
        label="תמונות הספר"
        value={tab}
        onChange={setTab}
        items={[
          ...(source ? [{ value: "source" as const, label: "תמונות מקור" }] : []),
          { value: "crops", label: "תקריבים", count: data.crops.length },
          { value: "catalog", label: "תמונות לקטלוג", count: chosen },
          { value: "cover", label: "תמונת שער" },
        ]}
      />
      {/* kept mounted: its selection and open views survive a look at another tab */}
      {source && <div hidden={tab !== "source"}>{source}</div>}
      {tab !== "source" && (
        <div className="card space-y-3 px-5 py-4">
          {tab === "crops" && <CropsTab itemId={itemId} crops={data.crops} photos={data.gallery.pictures} canEdit={data.canEdit} onChanged={load} />}
          {tab === "catalog" && <GalleryTab itemId={itemId} gallery={data.gallery} canEdit={data.canEdit} onSaved={load} preparing={preparing} />}
          {tab === "cover" && lotId && <LotCover lotId={lotId} canEdit={canEditCover} />}
          {tab === "cover" && !lotId && (
            <>
              {data.stale.design && <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">{data.stale.design}: מומלץ לבדוק את העיצוב</p>}
              {data.lot && (
                <p className="text-[12px] text-muted">
                  הספר נמצא בקטלוג (פריט <span className="num">{data.lot.lotNumber}</span>):{" "}
                  {data.lot.sharedCover ? "זו אותה תמונת שער גם בקטלוג. עריכה כאן או בלוט משנה אותה בשני המקומות." : "ללוט יש עיצוב משלו, והוא נערך בדף הפריט בקטלוג."}
                </p>
              )}
              <DesignStudio url={`/api/inventory/${itemId}/design`} initial={data.design} canEdit={data.canEdit} onChanged={load} preparing={data.finalize?.status === "PENDING"} />
            </>
          )}
        </div>
      )}
    </section>
  );
}
