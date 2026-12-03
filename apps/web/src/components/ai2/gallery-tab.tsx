"use client";

import { useEffect, useMemo, useState } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlertTriangle, ExternalLink, Minus, Plus, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { t } from "@/i18n";
import type { ItemGalleryView } from "@/server/services/gallery";

type Picture = ItemGalleryView["pictures"][number];
const keyOf = (p: { assetId: string | null; cropId: string | null }) => (p.cropId ? `c:${p.cropId}` : `a:${p.assetId}`);
const refOf = (k: string) => (k.startsWith("c:") ? { cropId: k.slice(2) } : { assetId: k.slice(2) });

type View = "catalog" | "unselected" | "all" | "crops";

export function GalleryTab({ itemId, gallery, canEdit, onSaved }: { itemId: string; gallery: ItemGalleryView; canEdit: boolean; onSaved: () => void }) {
  const toast = useToast();
  const initial = useMemo(() => gallery.pictures.filter((p) => p.selected).sort((a, b) => a.sortOrder - b.sortOrder).map(keyOf), [gallery]);
  const initialMain = useMemo(() => gallery.pictures.find((p) => p.isMain && p.selected), [gallery]);
  const [selected, setSelected] = useState<string[]>(initial);
  const [main, setMain] = useState<string | null>(initialMain ? keyOf(initialMain) : null);
  const [view, setView] = useState<View>(initial.length ? "catalog" : "all");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setSelected(initial);
    setMain(initialMain ? keyOf(initialMain) : null);
  }, [initial, initialMain]);

  const byKey = useMemo(() => new Map(gallery.pictures.map((p) => [keyOf(p), p])), [gallery]);
  const dirty = selected.join() !== initial.join() || (initialMain ? keyOf(initialMain) : null) !== main;
  // findings that no chosen picture proves (a warning, never a block)
  const unproven = useMemo(() => {
    const all = new Map<string, string>();
    const shown = new Set<string>();
    for (const p of gallery.pictures) for (const e of p.evidenceFor) {
      all.set(e.key, e.label);
      if (selected.includes(keyOf(p))) shown.add(e.key);
    }
    return [...all].filter(([k]) => !shown.has(k)).map(([, label]) => label);
  }, [gallery, selected]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const onDragEnd = (e: DragEndEvent) => {
    const over = e.over?.id;
    if (!over || over === e.active.id) return;
    setSelected((s) => arrayMove(s, s.indexOf(String(e.active.id)), s.indexOf(String(over))));
  };

  const toggle = (k: string) => {
    if (selected.includes(k)) {
      const p = byKey.get(k)!;
      const lost = p.evidenceFor.filter((e) => !gallery.pictures.some((o) => keyOf(o) !== k && selected.includes(keyOf(o)) && o.evidenceFor.some((x) => x.key === e.key)));
      if (lost.length) toast.warning("זו התמונה היחידה בגלריה שמוכיחה ממצא", { detail: lost.map((l) => l.label).join(" · ") });
      setSelected(selected.filter((x) => x !== k));
      if (main === k) setMain(null);
    } else setSelected([...selected, k]);
  };

  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/inventory/${itemId}/gallery`, { method: "PUT", json: { selected: selected.map(refOf), main: main ? refOf(main) : null } });
      toast.success("הגלריה נשמרה");
      onSaved();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const reset = async () => {
    setSaving(true);
    try {
      await api(`/api/inventory/${itemId}/gallery`, { method: "DELETE" });
      toast.success("הגלריה אופסה לבחירת ה-AI");
      onSaved();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const list =
    view === "catalog" ? selected.map((k) => byKey.get(k)!).filter(Boolean)
    : view === "unselected" ? gallery.pictures.filter((p) => !selected.includes(keyOf(p)))
    : view === "crops" ? gallery.pictures.filter((p) => p.type === "crop")
    : gallery.pictures.filter((p) => p.type === "photo");

  return (
    <div className="space-y-3" data-testid="gallery-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          variant="pill"
          label="סינון תמונות"
          value={view}
          onChange={setView}
          items={[
            { value: "catalog", label: "לקטלוג", count: selected.length },
            { value: "unselected", label: "לא נבחרו", count: gallery.pictures.length - selected.length },
            { value: "all", label: "כל התמונות", count: gallery.pictures.filter((p) => p.type === "photo").length },
            { value: "crops", label: "תקריבים", count: gallery.pictures.filter((p) => p.type === "crop").length },
          ]}
        />
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            {gallery.hasRecommendation && (
              <Button size="sm" variant="ghost" onClick={reset} disabled={saving}>
                איפוס לבחירת ה-AI
              </Button>
            )}
            <Button size="sm" variant="primary" onClick={save} loading={saving} disabled={!dirty && gallery.editedByPerson}>
              {dirty ? "שמירת הגלריה" : "אישור הגלריה"}
            </Button>
          </div>
        )}
      </div>
      {/* a recommendation nobody took yet: say so plainly instead of an empty "for the catalog" */}
      {canEdit && gallery.hasRecommendation && !initial.length && !dirty && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-info-soft px-3 py-2 text-[12.5px]" data-testid="gallery-recommendation">
          <span>
            ה-AI ממליץ על {gallery.pictures.filter((p) => p.aiSelected).length} תמונות. הן עדיין לא נבחרו: בספר שכבר אושר שום דבר לא משתנה בקטלוג בלי אישור, ובינתיים מוצגות בו כל התמונות.
          </span>
          <Button size="sm" variant="primary" onClick={reset} disabled={saving}>
            אימוץ ההמלצה
          </Button>
        </div>
      )}
      <p className="text-[12px] text-muted">
        {gallery.inForce && initial.length ?"הגלריה הזו תשמש בקטלוג (לוט עם בחירות משלו שומר עליהן)." : "המלצה בלבד: כל עוד לא נשמרה כאן או שהספר לא אושר, הקטלוג מציג את כל התמונות."} הסרה מהגלריה אינה מוחקת תמונה.
      </p>
      {gallery.stale && <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">{gallery.stale}</p>}
      {unproven.length > 0 && (
        <p className="flex items-start gap-2 rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn" data-testid="gallery-unproven">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          ממצאים שאין להם תמונה בגלריה: {unproven.join(" · ")}
        </p>
      )}
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={view === "catalog" ? selected : []} strategy={rectSortingStrategy}>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {list.map((p) => {
              const k = keyOf(p);
              return (
                <PictureCard
                  key={k}
                  id={k}
                  p={p}
                  sortable={canEdit && view === "catalog"}
                  order={selected.indexOf(k)}
                  selected={selected.includes(k)}
                  isMain={main === k}
                  canEdit={canEdit}
                  onToggle={() => toggle(k)}
                  onMain={() => {
                    if (!selected.includes(k)) setSelected([k, ...selected]);
                    setMain(k);
                  }}
                />
              );
            })}
          </ul>
        </SortableContext>
      </DndContext>
      {!list.length && <p className="py-6 text-center text-[13px] text-muted">אין תמונות להצגה כאן.</p>}
    </div>
  );
}

function PictureCard({ id, p, sortable, order, selected, isMain, canEdit, onToggle, onMain }: { id: string; p: Picture; sortable: boolean; order: number; selected: boolean; isMain: boolean; canEdit: boolean; onToggle: () => void; onMain: () => void }) {
  const s = useSortable({ id, disabled: !sortable });
  const label = p.type === "crop" ? (p.crop?.caption ?? "תקריב") : (t.categoryShort[p.category as keyof typeof t.categoryShort] ?? p.category);
  return (
    <li ref={s.setNodeRef} style={{ transform: CSS.Transform.toString(s.transform), transition: s.transition }} className={cn("card overflow-hidden", selected && "ring-2 ring-ink/70", s.isDragging && "z-10 opacity-80")} data-testid="gallery-picture" data-selected={selected}>
      <div className={cn("relative aspect-square bg-stone-2", sortable && "cursor-grab")} {...(sortable ? { ...s.attributes, ...s.listeners } : {})}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={p.thumbUrl} alt={label} className="size-full object-contain" loading="lazy" draggable={false} />
        {selected && order >= 0 && <span className="num absolute start-1.5 top-1.5 rounded bg-ink px-1.5 text-[11px] font-semibold leading-5 text-paper">{order + 1}</span>}
        {isMain && <span className="absolute end-1.5 top-1.5 rounded bg-accent px-1.5 text-[11px] font-medium leading-5 text-white">ראשית</span>}
      </div>
      <div className="space-y-1 px-2 py-1.5">
        <div className="flex items-center justify-between gap-1">
          <span className="truncate text-[12px] font-medium" title={label}>
            {label}
          </span>
          {p.aiSelected && <span className="shrink-0 text-[10.5px] text-info">בחירת AI</span>}
        </div>
        {p.reason && <p className="line-clamp-2 text-[11.5px] text-muted" title={p.reason}>{p.reason}</p>}
        {p.evidenceFor.length > 0 && <p className="line-clamp-2 text-[11.5px] text-ink-2">מוכיחה: {p.evidenceFor.map((e) => e.label).join(" · ")}</p>}
        {p.crop?.lowResolution && <p className="text-[11.5px] text-warn">רזולוציה נמוכה</p>}
        <div className="flex items-center justify-between">
          <a href={p.originalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[11.5px] text-muted underline">
            מקור <ExternalLink className="size-3" aria-hidden />
          </a>
          {canEdit && (
            <span className="flex gap-0.5">
              <button type="button" onClick={onMain} className={cn("rounded p-1 hover:bg-stone", isMain ? "text-accent" : "text-muted")} aria-label="קביעה כתמונה ראשית" title="תמונה ראשית">
                <Star className="size-3.5" />
              </button>
              <button type="button" onClick={onToggle} className="rounded p-1 text-muted hover:bg-stone hover:text-ink" aria-label={selected ? "הסרה מהגלריה" : "הוספה לגלריה"} title={selected ? "הסרה מהגלריה" : "הוספה לגלריה"}>
                {selected ? <Minus className="size-3.5" /> : <Plus className="size-3.5" />}
              </button>
            </span>
          )}
        </div>
      </div>
    </li>
  );
}
