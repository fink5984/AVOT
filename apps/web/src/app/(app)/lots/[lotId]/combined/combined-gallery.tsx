"use client";

import { useCallback, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Download, EyeOff, Plus, RotateCcw, Star } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { ExportDialog, type ExportScope } from "@/components/export-dialog";
import { ImageViewer, assetViewerDetails, type ViewerItem } from "@/components/image-viewer";
import { downloadOptions } from "@/lib/asset-versions";
import { t } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { AssetDto } from "@/server/services/asset-dto";

export type GalleryAsset = AssetDto & { hidden: boolean; book: { id: string; inventoryNumber: string; title: string; index: number } | null };

/**
 * "תמונות לקטלוג" of a combined lot: the pictures the lot publishes, each marked with its book; the other photos are
 * behind "הוספת תמונות". The photos stay owned by their books - this screen only chooses how the LOT shows them: which,
 * the order and the main photo. Selection and the download buttons use the normal export.
 */
export function CombinedGallery({
  lotId,
  lotNumber,
  initial,
  books,
  closeUps,
  canEdit,
  canDownload,
}: {
  lotId: string;
  lotNumber: number;
  initial: GalleryAsset[];
  books: { itemId: string; title: string }[];
  /** close-ups the lot publishes with the photos (chosen in each book) */
  closeUps: string[];
  canEdit: boolean;
  canDownload: boolean;
}) {
  const toast = useToast();
  const [assets, setAssets] = useState<GalleryAsset[]>(initial);
  const [filter, setFilter] = useState<string>("ALL");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<number | null>(null);
  const [exporting, setExporting] = useState<ExportScope | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const reload = useCallback(async () => {
    const r = await api<{ assets: GalleryAsset[] }>(`/api/lots/${lotId}/gallery`);
    setAssets(r.assets);
  }, [lotId]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (err) {
      toast.error(errorMessage(err));
      await reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  const visibleAll = useMemo(() => assets.filter((a) => !a.hidden), [assets]);
  const shown = useMemo(() => visibleAll.filter((a) => filter === "ALL" || a.book?.id === filter), [visibleAll, filter]);
  const others = useMemo(() => assets.filter((a) => a.hidden && (filter === "ALL" || a.book?.id === filter)), [assets, filter]);
  const canReorder = canEdit && filter === "ALL";

  /** Saves the order of the visible photos with `id` moved to the position of `before` (or by one step). */
  function reorder(order: string[]) {
    void run(() => api(`/api/lots/${lotId}/gallery`, { method: "PUT", json: { orderedAssetIds: order } }));
  }
  function step(id: string, dir: -1 | 1) {
    const ids = visibleAll.map((a) => a.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    reorder(ids);
  }
  function drop(targetId: string) {
    if (!dragId || dragId === targetId) return;
    const ids = visibleAll.map((a) => a.id).filter((x) => x !== dragId);
    const at = ids.indexOf(targetId);
    ids.splice(at < 0 ? ids.length : at, 0, dragId);
    setDragId(null);
    reorder(ids);
  }
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const viewerItems: ViewerItem[] = shown
    .map((a) => ({
      key: a.id,
      title: `${a.book?.inventoryNumber ?? ""} · ${t.category[a.category]}`,
      src: a.previewUrl ?? a.thumbUrl,
      fullSrc: a.processedUrl,
      originalSrc: `/api/assets/${a.id}/original`,
      download: canDownload ? downloadOptions(a) : null,
      hasProcessed: !!a.processed,
      rotation: a.rotation,
      ...assetViewerDetails(a),
    }));

  return (
    <Panel
      title={
        <span>
          תמונות לקטלוג <span className="num text-muted">({visibleAll.length + closeUps.length})</span>
        </span>
      }
      actions={
        canDownload && (
          <span className="flex items-center gap-1.5">
            {selected.size > 0 && (
              <Button size="sm" variant="primary" icon={<Download />} onClick={() => setExporting({ scope: "selection", assetIds: [...selected] })}>
                ייצוא {selected.size} נבחרות
              </Button>
            )}
            <Button size="sm" icon={<Download />} onClick={() => setExporting({ scope: "lot", lotId })} disabled={visibleAll.length === 0}>
              הורדת כל תמונות הלוט
            </Button>
          </span>
        )
      }
    >
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="סינון לפי ספר">
          <Chip active={filter === "ALL"} onClick={() => setFilter("ALL")}>
            כל הספרים <span className="num">{visibleAll.length}</span>
          </Chip>
          {books.map((b, i) => (
            <Chip key={b.itemId} active={filter === b.itemId} onClick={() => setFilter(b.itemId)} title={b.title}>
              ספר <span className="num">{i + 1}</span> <span className="num text-muted">({visibleAll.filter((a) => a.book?.id === b.itemId).length})</span>
            </Chip>
          ))}
          {canEdit && (
            <Button size="sm" variant="ghost" className="ms-auto" icon={<RotateCcw />} disabled={busy} onClick={() => run(() => api(`/api/lots/${lotId}/display`, { method: "POST", json: { reset: true } }))}>
              חזרה לבחירה של הספרים
            </Button>
          )}
        </div>
        {filter !== "ALL" && canEdit && <p className="text-[12px] text-muted">שינוי הסדר זמין בתצוגת כל הספרים.</p>}

        {shown.length === 0 ? (
          <p className="rounded-lg bg-stone px-4 py-8 text-center text-[13px] text-muted">{others.length ? "לא נבחרו תמונות לקטלוג." : "אין תמונות לספרי הלוט עדיין."}</p>
        ) : (
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
            {shown.map((a) => {
              const pos = visibleAll.findIndex((x) => x.id === a.id);
              return (
                <li
                  key={a.id}
                  draggable={canReorder}
                  onDragStart={() => setDragId(a.id)}
                  onDragOver={(e) => canReorder && e.preventDefault()}
                  onDrop={() => canReorder && drop(a.id)}
                  className={cn("group relative overflow-hidden rounded-lg bg-stone ring-1 ring-rule", a.isPrimary && "ring-2 ring-accent", dragId === a.id && "opacity-50")}
                >
                  <button
                    type="button"
                    className="block aspect-[4/3] w-full bg-stone-2"
                    onClick={() => {
                      const idx = viewerItems.findIndex((v) => v.key === a.id);
                      if (idx >= 0) setViewer(idx);
                    }}
                    aria-label={`צפייה בתמונה: ${a.book?.inventoryNumber ?? ""} ${t.category[a.category]}`}
                  >
                    {a.thumbUrl && <img src={a.thumbUrl} alt="" loading="lazy" className="size-full object-contain" style={{ transform: `rotate(${a.rotation}deg)` }} />}
                  </button>
                  {canDownload && (
                    <input
                      type="checkbox"
                      checked={selected.has(a.id)}
                      onChange={() => toggle(a.id)}
                      aria-label="בחירה לייצוא"
                      className="absolute start-2 top-2 size-4 accent-[var(--color-ink)]"
                    />
                  )}
                  {a.isPrimary && (
                    <span className="absolute end-2 top-2 inline-flex items-center gap-1 rounded bg-accent px-1.5 py-0.5 text-[11px] font-semibold text-white">
                      <Star className="size-3 fill-white" aria-hidden /> ראשית
                    </span>
                  )}
                  <div className="flex items-center gap-1 border-t border-rule bg-paper px-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate text-[11.5px]" title={a.book?.title}>
                      ספר <span className="num font-semibold">{a.book?.index}</span>
                    </span>
                    {canEdit && (
                      <span className="flex shrink-0 items-center">
                        {canReorder && (
                          <>
                            <IconButton size="sm" label="קדימה" disabled={busy || pos <= 0} onClick={() => step(a.id, -1)}>
                              <ArrowRight />
                            </IconButton>
                            <IconButton size="sm" label="אחורה" disabled={busy || pos < 0 || pos === visibleAll.length - 1} onClick={() => step(a.id, 1)}>
                              <ArrowLeft />
                            </IconButton>
                          </>
                        )}
                        <IconButton size="sm" label="תמונה ראשית של הלוט" disabled={busy || a.isPrimary} onClick={() => run(() => api(`/api/assets/${a.id}/primary?lotId=${lotId}`, { method: "POST" }))}>
                          <Star className={a.isPrimary ? "fill-accent text-accent" : ""} />
                        </IconButton>
                        <IconButton size="sm" label="הסרה מהקטלוג" disabled={busy} onClick={() => run(() => api(`/api/lots/${lotId}/display`, { method: "POST", json: { assetId: a.id, hidden: true } }))}>
                          <EyeOff />
                        </IconButton>
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {closeUps.length > 0 && filter === "ALL" && (
          <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
            ותקריבים:
            {closeUps.map((id) => (
              <img key={id} src={`/api/crops/${id}/image?size=thumb`} alt="תקריב" loading="lazy" className="size-12 rounded border border-rule bg-stone object-contain" />
            ))}
          </div>
        )}
        {others.length > 0 && (
          <>
            {canEdit && (
              <Button size="sm" variant="ghost" icon={<Plus />} aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
                {adding ? "סגירה" : `הוספת תמונות (${others.length})`}
              </Button>
            )}
            {adding && (
              <ul className="grid grid-cols-3 gap-2 rounded-lg bg-stone-2 p-2 sm:grid-cols-5 lg:grid-cols-6" aria-label="תמונות שאינן בקטלוג">
                {others.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`הוספה לקטלוג: ספר ${a.book?.index ?? ""} ${t.category[a.category]}`}
                      onClick={() => run(() => api(`/api/lots/${lotId}/display`, { method: "POST", json: { assetId: a.id, hidden: false } }))}
                      className="block w-full overflow-hidden rounded-md bg-paper text-[11.5px] ring-1 ring-rule hover:ring-2 hover:ring-accent"
                    >
                      <span className="block aspect-[4/3]">{a.thumbUrl && <img src={a.thumbUrl} alt="" loading="lazy" className="size-full object-contain" style={{ transform: `rotate(${a.rotation}deg)` }} />}</span>
                      <span className="block py-1">ספר <span className="num">{a.book?.index}</span></span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <p className="text-[12px] text-muted">הבחירה, הסדר והתמונה הראשית חלים על לוט {lotNumber} בלבד.</p>
      </div>

      {viewer !== null && viewerItems.length > 0 && <ImageViewer items={viewerItems} index={Math.min(viewer, viewerItems.length - 1)} onIndex={setViewer} onClose={() => setViewer(null)} />}
      {exporting && <ExportDialog open onClose={() => setExporting(null)} request={exporting} title={exporting.scope === "lot" ? `תמונות לוט ${lotNumber}` : "ייצוא תמונות נבחרות"} />}
    </Panel>
  );
}

function Chip({ active, onClick, children, title }: { active: boolean; onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className={cn("rounded-full border px-3 py-1 text-[12.5px] transition-colors", active ? "border-ink bg-ink text-paper" : "border-rule-strong bg-paper text-ink-2 hover:bg-stone-2")}
    >
      {children}
    </button>
  );
}
