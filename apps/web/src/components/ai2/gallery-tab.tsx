"use client";

import { useEffect, useMemo, useState } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlertTriangle, ArrowLeft, ArrowRight, ExternalLink, Minus, Plus, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { t } from "@/i18n";
import type { ItemGalleryView } from "@/server/services/gallery";

type Picture = ItemGalleryView["pictures"][number];
const keyOf = (p: { assetId: string | null; cropId: string | null }) => (p.cropId ? `c:${p.cropId}` : `a:${p.assetId}`);
const refOf = (k: string) => (k.startsWith("c:") ? { cropId: k.slice(2) } : { assetId: k.slice(2) });

export function GalleryTab({ itemId, gallery, canEdit, onSaved }: { itemId: string; gallery: ItemGalleryView; canEdit: boolean; onSaved: () => void }) {
  const toast = useToast();
  const initial = useMemo(() => gallery.pictures.filter((p) => p.selected).sort((a, b) => a.sortOrder - b.sortOrder).map(keyOf), [gallery]);
  const initialMain = useMemo(() => gallery.pictures.find((p) => p.isMain && p.selected), [gallery]);
  const [selected, setSelected] = useState<string[]>(initial);
  const [main, setMain] = useState<string | null>(initialMain ? keyOf(initialMain) : null);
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

  const chosen = selected.map((k) => byKey.get(k)!).filter(Boolean);
  const rest = gallery.pictures.filter((p) => !selected.includes(keyOf(p)));
  const move = (k: string, by: number) => {
    const at = selected.indexOf(k);
    if (at + by >= 0 && at + by < selected.length) setSelected(arrayMove(selected, at, at + by));
  };
  const card = (p: Picture) => {
    const k = keyOf(p);
    const at = selected.indexOf(k);
    return (
      <PictureCard
        key={k}
        id={k}
        p={p}
        sortable={canEdit && at >= 0}
        order={at}
        selected={at >= 0}
        isMain={main === k}
        canEdit={canEdit}
        onToggle={() => toggle(k)}
        onMove={at >= 0 ? (by) => move(k, by) : undefined}
        onMain={() => {
          if (!selected.includes(k)) setSelected([k, ...selected]);
          setMain(k);
        }}
      />
    );
  };

  return (
    <div className="space-y-3" data-testid="gallery-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold">
          בקטלוג <span className="num text-muted">({chosen.length})</span>
        </h3>
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            {gallery.hasRecommendation && initial.length > 0 && (
              <Button size="sm" variant="ghost" onClick={reset} disabled={saving}>
                איפוס לבחירת ה-AI
              </Button>
            )}
            {(dirty || (initial.length > 0 && !gallery.editedByPerson)) && (
            <Button size="sm" variant="primary" onClick={save} loading={saving} disabled={!dirty && gallery.editedByPerson}>
              {dirty ? "שמירת הגלריה" : "אישור הגלריה"}
            </Button>
            )}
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
      {(initial.length > 0 || !gallery.hasRecommendation) && <p className="text-[12px] text-muted">
        {gallery.inForce && initial.length ?"הגלריה הזו תשמש בקטלוג (לוט עם בחירות משלו שומר עליהן)." : "המלצה בלבד: כל עוד לא נשמרה כאן או שהספר לא אושר, הקטלוג מציג את כל התמונות."} הסרה מהגלריה אינה מוחקת תמונה.
      </p>}
      {gallery.stale && <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">{gallery.stale}</p>}
      {chosen.length > 0 && unproven.length > 0 && (
        <p className="flex items-start gap-2 rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn" data-testid="gallery-unproven">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          ממצאים שאין להם תמונה בגלריה: {unproven.join(" · ")}
        </p>
      )}
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={selected} strategy={rectSortingStrategy}>
          <ul className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5" data-testid="gallery-chosen">
            {chosen.map(card)}
          </ul>
        </SortableContext>
        {!chosen.length && <p className="rounded-md border border-dashed border-rule-strong py-6 text-center text-[13px] text-muted">עדיין לא נבחרו תמונות לקטלוג. מוסיפים מהרשימה שלמטה.</p>}
        {rest.length > 0 && (
          <>
            <h3 className="border-t border-rule pt-3 text-[13px] font-semibold">
              להוספה לקטלוג <span className="num text-muted">({rest.length})</span>
            </h3>
            <SortableContext items={[]} strategy={rectSortingStrategy}>
              <ul className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5" data-testid="gallery-rest">
                {rest.map(card)}
              </ul>
            </SortableContext>
          </>
        )}
      </DndContext>
    </div>
  );
}

function PictureCard({ id, p, sortable, order, selected, isMain, canEdit, onToggle, onMain, onMove }: { id: string; p: Picture; sortable: boolean; order: number; selected: boolean; isMain: boolean; canEdit: boolean; onToggle: () => void; onMain: () => void; onMove?: (by: number) => void }) {
  const s = useSortable({ id, disabled: !sortable });
  const label = p.type === "crop" ? (p.crop?.caption ?? "תקריב") : (t.categoryShort[p.category as keyof typeof t.categoryShort] ?? p.category);
  return (
    // the same tile as the source photos; what it proves and why it was chosen are read by pointing at it
    <li ref={s.setNodeRef} style={{ transform: CSS.Transform.toString(s.transform), transition: s.transition }} className={cn("group relative", s.isDragging && "z-10 opacity-80")} data-testid="gallery-picture" data-selected={selected} title={[p.reason, p.evidenceFor.length ? `מוכיחה: ${p.evidenceFor.map((e) => e.label).join(" · ")}` : null].filter(Boolean).join("\n") || undefined}>
      <div className={cn("relative overflow-hidden rounded-lg bg-stone ring-1", selected ? "ring-2 ring-ink" : "ring-rule group-hover:ring-rule-strong")}>
        <div className={cn("relative block aspect-[4/3] w-full overflow-hidden", sortable && "cursor-grab")} {...(sortable ? { ...s.attributes, ...s.listeners } : {})}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={p.thumbUrl} alt={label} className="size-full object-contain" loading="lazy" draggable={false} />
        </div>
        {selected && order >= 0 && <span className="num absolute start-1.5 top-1.5 rounded bg-ink px-1.5 text-[11px] font-semibold leading-5 text-paper">{order + 1}</span>}
        {canEdit && (
          <button type="button" onClick={onToggle} className={cn("absolute end-1.5 top-1.5 flex size-6 items-center justify-center rounded-md shadow-card ring-1 ring-black/5", selected ? "bg-paper/90 text-ink" : "bg-ink text-paper")} aria-label={selected ? "הסרה מהגלריה" : "הוספה לגלריה"} title={selected ? "הסרה מהקטלוג" : "הוספה לקטלוג"}>
            {selected ? <Minus className="size-3.5" aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
          </button>
        )}
        {isMain && <span className="absolute bottom-1.5 start-1.5 rounded-full bg-ink/85 px-2 py-0.5 text-[11px] font-medium text-paper">ראשית</span>}
        {p.aiSelected && <span className="absolute bottom-1.5 end-1.5 rounded-full bg-paper/90 px-1.5 text-[10.5px] leading-5 text-info">בחירת AI</span>}
      </div>
      <div className="flex items-center justify-between gap-1 pt-1">
        <span className="truncate text-[12px] text-ink-2" title={label}>
          {label}
          {p.crop?.lowResolution && <span className="text-warn"> · רזולוציה נמוכה</span>}
        </span>
        <span className="flex shrink-0">
          {canEdit && onMove && (
            <>
              <button type="button" onClick={() => onMove(-1)} className="rounded p-1 text-muted hover:bg-stone hover:text-ink" aria-label="הקדמה בסדר" title="הקדמה">
                <ArrowRight className="size-3.5" />
              </button>
              <button type="button" onClick={() => onMove(1)} className="rounded p-1 text-muted hover:bg-stone hover:text-ink" aria-label="איחור בסדר" title="איחור">
                <ArrowLeft className="size-3.5" />
              </button>
            </>
          )}
          {canEdit && (
            <button type="button" onClick={onMain} className={cn("rounded p-1 hover:bg-stone", isMain ? "text-accent" : "text-muted")} aria-label="קביעה כתמונה ראשית" title="תמונה ראשית">
              <Star className="size-3.5" />
            </button>
          )}
          <a href={p.originalUrl} target="_blank" rel="noopener noreferrer" className="rounded p-1 text-muted hover:bg-stone hover:text-ink" aria-label="מקור" title="פתיחת המקור">
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </span>
      </div>
    </li>
  );
}
