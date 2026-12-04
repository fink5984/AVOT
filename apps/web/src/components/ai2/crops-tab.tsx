"use client";

import { useRef, useState } from "react";
import { Crop, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Input, Select } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { t } from "@/i18n";
import type { CropDto } from "@/server/services/crops";
import type { ItemGalleryView } from "@/server/services/gallery";

export const CROP_KIND_LABEL: Record<string, string> = { title_page: "דף שער", signature: "חתימה", stamp: "חותמת", dedication: "הקדשה", gloss: "הגהה בכתב יד", binding: "כריכה", damage: "פגם", illustration: "איור", other: "פרט" };

type Box = { x: number; y: number; w: number; h: number };

/** Close-ups: cut by the server from the source photo; borders can be corrected by hand, re-made or removed. */
export function CropsTab({ itemId, crops, photos, canEdit, onChanged }: { itemId: string; crops: CropDto[]; photos: ItemGalleryView["pictures"]; canEdit: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<{ crop: CropDto | null; assetId: string } | null>(null);
  const [newFrom, setNewFrom] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const sources = photos.filter((p) => p.type === "photo");

  const act = async (id: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(id);
    try {
      await fn();
      toast.success(done);
      onChanged();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="crops-tab">
      {canEdit && sources.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Select value={newFrom} onChange={(e) => setNewFrom(e.target.value)} className="w-auto" aria-label="תמונת מקור לתקריב חדש">
            <option value="">תקריב חדש מתוך תמונה...</option>
            {sources.map((p, i) => (
              <option key={p.assetId!} value={p.assetId!}>
                {i + 1}. {t.categoryShort[p.category as keyof typeof t.categoryShort] ?? p.category}
              </option>
            ))}
          </Select>
          <Button size="sm" icon={<Crop />} disabled={!newFrom} onClick={() => setEditing({ crop: null, assetId: newFrom })}>
            סימון אזור
          </Button>
        </div>
      )}
      {crops.length === 0 ? (
        <p className="py-6 text-center text-[13px] text-muted">אין תקריבים.</p>
      ) : (
        <ul className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
          {crops.map((c) => (
            <li key={c.id} data-testid="crop-card" data-kind={c.kind} title={c.reason ?? undefined}>
              <a href={c.url} target="_blank" rel="noopener noreferrer" className="block aspect-[4/3] overflow-hidden rounded-lg bg-stone ring-1 ring-rule hover:ring-rule-strong">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={c.thumbUrl} alt={c.caption ?? CROP_KIND_LABEL[c.kind] ?? "תקריב"} className="size-full object-contain" decoding="async" />
              </a>
              <div className="space-y-0.5 pt-1 text-[12px]">
                <div className="truncate text-ink-2" title={c.caption ?? undefined}>{CROP_KIND_LABEL[c.kind] ?? c.kind}{c.caption ? `: ${c.caption}` : ""}</div>
                <div className="truncate text-[11.5px] text-muted">
                  {c.source === "MANUAL" ? "נקבע ידנית" : "הצעת AI"}
                  {c.lowResolution && <span className="text-warn"> · רזולוציה נמוכה</span>}
                </div>
                {c.stale && <div className="text-warn">תמונת המקור השתנה מאז החיתוך</div>}
                {canEdit && (
                  <div className="flex items-center justify-between gap-2">
                    <Checkbox label="בשער" checked={c.forDesign} onChange={(e) => act(c.id, () => api(`/api/crops/${c.id}`, { method: "PATCH", json: { forDesign: e.target.checked } }), "עודכן")} />
                    <span className="flex gap-0.5">
                      <button type="button" className="rounded p-1.5 text-muted hover:bg-stone hover:text-ink" aria-label="גבולות" title="תיקון גבולות" onClick={() => setEditing({ crop: c, assetId: c.sourceAssetId })}>
                        <Crop className="size-3.5" aria-hidden />
                      </button>
                      <button type="button" className="rounded p-1.5 text-muted hover:bg-stone hover:text-ink disabled:opacity-40" aria-label="מחדש" title="יצירה מחדש" disabled={busy === c.id} onClick={() => act(c.id, () => api(`/api/crops/${c.id}`, { method: "PATCH", json: { recut: true } }), "התקריב נוצר מחדש")}>
                        <RotateCcw className="size-3.5" aria-hidden />
                      </button>
                      <button type="button" className="rounded p-1.5 text-muted hover:bg-stone hover:text-danger" aria-label="הסרה" title="הסרה (תמונת המקור לא משתנה)" onClick={() => act(c.id, () => api(`/api/crops/${c.id}`, { method: "DELETE" }), "התקריב הוסר (תמונת המקור לא שונתה)")}>
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </span>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && <CropEditor itemId={itemId} assetId={editing.assetId} crop={editing.crop} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />}
    </div>
  );
}

/** Drag a rectangle over the source (the same coordinate space the server cuts in: relative 0..1). */
function CropEditor({ itemId, assetId, crop, onClose, onSaved }: { itemId: string; assetId: string; crop: CropDto | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [box, setBox] = useState<Box | null>(crop?.box ?? null);
  const [kind, setKind] = useState(crop?.kind ?? "signature");
  const [caption, setCaption] = useState(crop?.caption ?? "");
  const [saving, setSaving] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const from = useRef<{ x: number; y: number } | null>(null);

  const point = (e: React.PointerEvent) => {
    const r = area.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const move = (e: React.PointerEvent) => {
    if (!from.current) return;
    const p = point(e);
    setBox({ x: Math.min(from.current.x, p.x), y: Math.min(from.current.y, p.y), w: Math.abs(p.x - from.current.x), h: Math.abs(p.y - from.current.y) });
  };

  const save = async () => {
    if (!box || box.w < 0.02 || box.h < 0.01) return toast.error("סמנו אזור בתמונה");
    setSaving(true);
    try {
      if (crop) await api(`/api/crops/${crop.id}`, { method: "PATCH", json: { box, caption: caption || null } });
      else await api(`/api/inventory/${itemId}/crops`, { method: "POST", json: { assetId, box, kind, caption: caption || null, forDesign: ["signature", "stamp", "dedication", "gloss"].includes(kind) } });
      toast.success("התקריב נשמר");
      onSaved();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={crop ? "תיקון גבולות התקריב" : "תקריב חדש"}
      description="גררו מלבן על האזור. החיתוך נעשה מקובץ המקור; תמונת המקור לא משתנה."
      width="xl"
      footer={
        <>
          <Button variant="primary" onClick={save} loading={saving}>
            שמירה
          </Button>
          <Button variant="ghost" onClick={onClose}>
            ביטול
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {!crop && (
            <Select value={kind} onChange={(e) => setKind(e.target.value)} className="w-auto" aria-label="סוג התקריב">
              {Object.entries(CROP_KIND_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
          )}
          <Input value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="כיתוב (לא חובה)" className="min-w-52 flex-1" maxLength={160} />
        </div>
        <div className="flex justify-center" dir="ltr">
          <div
            ref={area}
            className="relative inline-block cursor-crosshair touch-none select-none"
            data-testid="crop-editor-area"
            onPointerDown={(e) => {
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
              from.current = point(e);
              setBox({ ...from.current, w: 0, h: 0 });
            }}
            onPointerMove={move}
            onPointerUp={() => (from.current = null)}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/api/inventory/${itemId}/crop-source/${assetId}`} alt="תמונת המקור" className="max-h-[55vh] max-w-full" draggable={false} />
            {box && <div className="pointer-events-none absolute border-2 border-accent bg-accent/10" style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }} />}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
