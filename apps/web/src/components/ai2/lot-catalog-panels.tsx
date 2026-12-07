"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { ValuationDto } from "@/server/services/valuations";
import type { DesignView } from "@/server/services/designs";
import { ValuationView } from "./valuation-view";
import { DesignStudio } from "./design-studio";

/* The catalog side of the AI preparation on a lot: the price recommendation beside the starting price, what the lot publishes, and its own cover. */

interface LotValuation {
  combined: boolean;
  startingPrice: string | null;
  priceVersion: number;
  lot: ValuationDto | null;
  book: ValuationDto | null;
}

export function LotValuationPanel({ lotId, canSetPrice }: { lotId: string; canSetPrice: boolean }) {
  const toast = useToast();
  const [data, setData] = useState<LotValuation | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<LotValuation>(`/api/lots/${lotId}/valuation`).then(setData), [lotId]);
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);
  if (!data) return null;
  const v = data.lot ?? data.book;
  if (!v && !data.combined) return null;

  const run = async (body: unknown, done: string) => {
    setBusy(true);
    try {
      await api(`/api/lots/${lotId}/valuation`, { method: "POST", json: body });
      toast.success(done);
      // the price panel above reads the server again
      window.location.reload();
    } catch (e) {
      toast.error(errorMessage(e));
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="המלצת AI למחיר">
      <div className="space-y-2 px-4 py-3 text-[13px]" data-testid="lot-valuation">
        {v?.status === "OK" && v.opening !== null ? (
          <>
            <p>
              פתיחה מומלצת: <span className="num font-semibold">${v.opening.toLocaleString("en-US")}</span>
              <span className="text-muted">
                {" "}
                · טווח <span className="num">{v.low}-{v.high}</span> · {v.sourcesCount} מקורות
              </span>
            </p>
            {v.stale && <p className="text-[12px] text-warn">{v.stale}</p>}
            {canSetPrice && v.currency === "USD" && Number(data.startingPrice) !== v.opening && (
              <Button size="sm" loading={busy} onClick={() => run({ action: "adopt", valuationId: v.id, expectedVersion: data.priceVersion }, "מחיר הפתיחה עודכן לפי ההמלצה")}>
                אימוץ ההמלצה{data.startingPrice ? ` (במקום $${Number(data.startingPrice).toLocaleString("en-US")})` : ""}
              </Button>
            )}
          </>
        ) : (
          <p className="text-muted">{v ? "אין מספיק מקורות להמלצה." : "אין עדיין הערכה ללוט המשולב."}</p>
        )}
        {data.combined && (
          <Button size="sm" variant="ghost" loading={busy} onClick={() => run({ action: "estimate" }, "חושבה הערכה ללוט המשולב")}>
            {data.lot ? "חישוב מחדש ללוט" : "חישוב הערכה ללוט"}
          </Button>
        )}
        {v && (
          <>
            <button type="button" className="flex items-center gap-1 text-[12px] text-muted underline" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              פירוט ומקורות <ChevronDown className={cn("size-3", open && "rotate-180")} />
            </button>
            {open && <ValuationView v={v} />}
          </>
        )}
      </div>
    </Panel>
  );
}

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
      {open && <div className="border-t border-rule px-5 py-4">{view ? <DesignStudio url={`/api/lots/${lotId}/design`} initial={view} canEdit={canEdit} label={combined ? "לוט" : "פריט בקטלוג"} waiting={combined ? "תמונת השער של הלוט תיווצר אחרי אישור הפרטים של כל הספרים שבו." : undefined} /> : <p className="text-[13px] text-muted">טוען...</p>}</div>}
    </section>
  );
}
