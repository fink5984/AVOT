"use client";

import { addMoney, formatUsd } from "@/lib/money";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRightLeft, Ban, ListOrdered, GripVertical, UserRound, SlidersHorizontal, BookPlus, Camera, CircleCheck, CircleDashed, Copy, CornerDownLeft, Eye, EyeOff, Gavel, Layers, Library, MoreHorizontal, Pencil, Plus, Search, Sparkles, Trash2, X } from "lucide-react";
import { AI_ANALYSIS_STATUSES, COMMERCIAL_STATUSES, ITEM_REVIEW_STATUSES, ITEM_TYPES, LOT_STATUSES, PHOTO_CATEGORIES, type CommercialStatus, type ItemReviewStatus, type LotStatus, type PhotoCategory } from "@avot/shared";
import { ClientFilter } from "@/components/list/client-filter";
import type { FilterGroup } from "@/components/list/list-controls";
import { matchesLotFilters } from "@/lib/lot-filters";
import type { LotReview } from "@/server/services/lots";
import { Button, ButtonLink, IconButton } from "@/components/ui/button";
import { CommercialStatusBadge, LOT_TONE, LotStatusBadge, ReviewStatusBadge, toneDot } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/field";
import { Menu } from "@/components/ui/menu";

type MenuItems = React.ComponentProps<typeof Menu>["items"];
import { EmptyState, PageBody } from "@/components/ui/misc";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { LotFormDialog, type LotFormValue } from "@/components/lot-form-dialog";
import { AddFromInventoryDialog } from "@/components/inventory/add-from-inventory-dialog";
import { QuickBookDialog } from "@/components/consignors/quick-book-dialog";
import { ConsignorPickDialog } from "@/components/consignors/consignor-pick-dialog";
import { MergeLotsDialog } from "./merge-lots-dialog";
import { BulkConsignorDialog } from "@/components/consignors/bulk-consignor-dialog";
import { AiAnalyzeButton, type AiButtonState } from "@/components/ai/ai-button";
import { fmt, t } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { matchesTokens } from "@/lib/search-text";
import { applyBlockMove, applyMove } from "@/lib/lot-order";
import { useRememberedState } from "@/lib/nav-memory";
import { OpenNotesBadge } from "@/components/review-notes/open-notes-badge";
import { ConsignorChangeBadge } from "@/components/consignor-changes/pending-badge";
import { LotPriceCell } from "@/components/lot-price";
import { RecordSaleDialog } from "@/components/sales/record-sale-dialog";

export interface LotRow {
  id: string;
  lotNumber: number;
  sortOrder: number;
  title: string;
  subtitle: string | null;
  author: string | null;
  status: LotStatus;
  photoCount: number;
  counts: Record<PhotoCategory, number>;
  thumbAssetId: string | null;
  updatedAt: string;
  inventoryItemId: string;
  inventoryNumber: string;
  assignmentStatus: "ACTIVE" | "ENDED";
  commercialStatus: CommercialStatus;
  locationLabel: string | null;
  /** starting price in USD ("150.00"), null = not set */
  startingPrice: string | null;
  priceVersion: number;
  /** 1 for an ordinary lot, 2+ for a combined lot */
  bookCount: number;
  books: { itemId: string; inventoryNumber: string; title: string; locationLabel: string | null; consignorId: string | null; openNotes: number; ai: AiButtonState }[];
  /** open "הערות לבדיקה" over all the lot's books (internal, never sent to AI) */
  openNotes: number;
  /** books of the lot with a consignor proposal waiting */
  consignorChanges: string[];
  /** hidden in the sale: buyers do not see it */
  hidden: boolean;
  consignorId: string | null;
  consignorName: string | null;
  /** the book's review state, from the inventory (never stored on the lot); aggregated for a combined lot */
  review: LotReview;
  bibliography: { author: string | null; printPlace: string | null; printYear: string | null };
  /** the kinds and categories of the lot's books (the extended filter) */
  itemTypes: string[];
  categoryIds: string[];
}

type Sort = "number" | "title" | "updated" | "status" | "review";
/** the books that need a person first */
const REVIEW_ORDER: ItemReviewStatus[] = ["PENDING_REVIEW", "IN_REVIEW", "NOT_STARTED", "APPROVED"];
const REVIEW_FILTER_LABEL: Record<ItemReviewStatus, string> = { PENDING_REVIEW: "ממתין לבדיקה", IN_REVIEW: "בבדיקה", APPROVED: "מאושר", NOT_STARTED: "טרם נותח" };

/** "מחבר · מקום · שנה" */
const identLine = (l: LotRow) => [l.bibliography.author ?? l.author, l.bibliography.printPlace, l.bibliography.printYear].filter(Boolean).join(" · ");

/** the quiet line under the review badge: who edited / approved, or the per-book tally of a combined lot */
function reviewNote(r: LotReview): string | null {
  if (r.total > 1) {
    return [`${r.total} ספרים`, `${r.approved} מאושרים`, r.inReview ? `${r.inReview} בבדיקה` : null, r.pending ? `${r.pending} ממתינים` : null, r.notStarted ? `${r.notStarted} טרם נותחו` : null].filter(Boolean).join(" · ");
  }
  if (r.status === "APPROVED" && r.approvedBy) return `מאושר - ${r.approvedBy}${r.approvedAt ? `, ${fmt.date(r.approvedAt)}` : ""}`;
  if (r.lastEditBy) return `נערך לאחרונה על ידי ${r.lastEditBy}`;
  return null;
}

function ReviewCell({ review }: { review: LotReview }) {
  const note = reviewNote(review);
  return (
    <div className="min-w-0">
      <ReviewStatusBadge status={review.status} />
      {note && <div className="mt-0.5 text-[11.5px] leading-snug text-muted">{note}</div>}
      {review.lastEditAt && review.total === 1 && review.status !== "APPROVED" && <div className="text-[11px] text-faint">{fmt.relative(review.lastEditAt)}</div>}
    </div>
  );
}

function HiddenBadge({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-md bg-stone px-1.5 py-0.5 text-[11.5px] font-semibold text-ink-2", className)} title="הפריט מוסתר מהקונים">
      <EyeOff className="size-3" aria-hidden />
      מוסתר
    </span>
  );
}

export function LotsTable({
  catalogId,
  locked = false,
  catalogLabel,
  lots: lotsFromServer,
  categories = [],
  initialStatus,
  otherCatalogs,
  perms,
}: {
  catalogId: string;
  /** the catalog is published: order and prices of lots on offer are locked */
  locked?: boolean;
  catalogLabel: string;
  lots: LotRow[];
  /** the categories the extended filter offers (id and label) */
  categories?: { id: string; label: string }[];
  initialStatus: string;
  otherCatalogs: { id: string; number: string; name: string; house?: string }[];
  perms: { create: boolean; edit: boolean; status: boolean; capture: boolean; commercial?: boolean; assign?: boolean; ai?: boolean; price?: boolean };
}) {
  const router = useRouter();
  const toast = useToast();
  // the lots as the screen shows them: a drag changes the numbers at once, the server follows (see commitMove)
  const [lots, setLots] = useState(lotsFromServer);
  const lotsRef = useRef(lots);
  const saving = useRef(0);
  const failed = useRef(false);
  const chain = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    // fresh data from the server replaces ours only when nothing of ours is still on its way
    if (saving.current === 0) {
      lotsRef.current = lotsFromServer;
      setLots(lotsFromServer);
    }
  }, [lotsFromServer]);
  const [dragging, setDragging] = useState(false);
  /** how many lots go together with the one being dragged (it is one of several chosen): 0 when it goes alone */
  const [dragGroup, setDragGroup] = useState(0);
  // the screen state of this list is remembered for a return from a lot (see lib/nav-memory.ts); a new entry from the menu starts clean
  const [q, setQ] = useRememberedState("q", "");
  const [status, setStatus] = useRememberedState("status", initialStatus);
  const [sort, setSort] = useRememberedState<Sort>("sort", "number");
  /** the extended filter window ("סינון"): the same shape as the inventory's address parameters */
  const [filters, setFilters] = useRememberedState<Record<string, string>>("filters", {});
  /** show only the active lots that still have no starting price */
  const [missingPrice, setMissingPrice] = useRememberedState("missingPrice", false);
  /** phones: the status / review / sort controls live behind one button */
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [quickTitle, setQuickTitle] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [dupFor, setDupFor] = useState<LotRow | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editLot, setEditLot] = useState<LotFormValue | null>(null);
  const [moveIds, setMoveIds] = useState<string[] | null>(null);
  /** the lots chosen to be moved together to one place of this catalog */
  const [placeIds, setPlaceIds] = useState<string[] | null>(null);
  const [removeIds, setRemoveIds] = useState<string[] | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [consignorFor, setConsignorFor] = useState<string[] | null>(null);
  const [aiLot, setAiLot] = useState<LotRow | null>(null);
  /** "נמכר": the buyer and the hammer price are recorded together with the sale */
  const [saleFor, setSaleFor] = useState<LotRow | null>(null);
  const quickRef = useRef<HTMLInputElement>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

  /**
   * A lot dropped on another place. The numbers change on screen at once; the requests go one after the other, each one
   * saying which number the lot had (so a stale screen is refused). The first failure stops the rest, and the screen is
   * read again from the server when the last request ends.
   */
  function commitMove(lotId: string, to: number) {
    const lot = lotsRef.current.find((l) => l.id === lotId);
    if (!lot || lot.lotNumber === to) return;
    const expectedNumber = lot.lotNumber;
    lotsRef.current = applyMove(lotsRef.current, lotId, to);
    setLots(lotsRef.current);
    saving.current++;
    chain.current = chain.current
      .then(async () => {
        if (failed.current) return;
        try {
          await api(`/api/catalogs/${catalogId}/lots/move`, { method: "POST", json: { lotId, toNumber: to, expectedNumber } });
        } catch (err) {
          failed.current = true;
          toast.error(errorMessage(err));
        }
      })
      .finally(() => {
        saving.current--;
        if (saving.current === 0) {
          failed.current = false;
          router.refresh();
        }
      });
  }

  /**
   * Several chosen lots dragged together: dropped on a row, the dragged one ends where that row was and the rest of the
   * chosen lots stay with it in the order they have. Same rules as a single drop: the screen changes at once, the request
   * waits its turn in the chain and says which numbers the lots had.
   */
  function commitBlock(ids: string[], activeId: string, dropNumber: number) {
    const current = lotsRef.current;
    const block = current.filter((l) => ids.includes(l.id)).sort((a, b) => a.lotNumber - b.lotNumber);
    const at = block.findIndex((l) => l.id === activeId);
    if (block.length < 2 || at < 0) return;
    const to = dropNumber - at;
    const changes = applyBlockMove(current, block.map((l) => l.id), to);
    if (!changes.size) return;
    const expected = block.map((l) => ({ lotId: l.id, number: l.lotNumber }));
    lotsRef.current = current.map((l) => (changes.has(l.id) ? { ...l, lotNumber: changes.get(l.id)! } : l));
    setLots(lotsRef.current);
    saving.current++;
    chain.current = chain.current
      .then(async () => {
        if (failed.current) return;
        try {
          await api(`/api/catalogs/${catalogId}/lots/move-many`, { method: "POST", json: { lots: expected, toNumber: to } });
        } catch (err) {
          failed.current = true;
          toast.error(errorMessage(err));
        }
      })
      .finally(() => {
        saving.current--;
        if (saving.current === 0) {
          failed.current = false;
          router.refresh();
        }
      });
  }

  const visible = useMemo(() => {
    let rows = lots.filter((l) => (status === "ALL" || l.status === status) && matchesLotFilters(l, filters) && (!missingPrice || (l.assignmentStatus === "ACTIVE" && l.startingPrice === null)));
    // every word has to match something in the lot (any order); the lot number and a book's inventory number count too
    if (q.trim()) {
      rows = rows.filter((l) => matchesTokens([l.lotNumber, l.title, l.subtitle, l.author, l.inventoryNumber, l.bibliography.author, l.bibliography.printPlace, l.bibliography.printYear, ...l.books.flatMap((b) => [b.inventoryNumber, b.title])], q));
    }
    const sorted = [...rows];
    if (sort === "number") sorted.sort((a, b) => a.lotNumber - b.lotNumber);
    if (sort === "title") sorted.sort((a, b) => a.title.localeCompare(b.title, "he"));
    if (sort === "updated") sorted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (sort === "review") sorted.sort((a, b) => REVIEW_ORDER.indexOf(a.review.status) - REVIEW_ORDER.indexOf(b.review.status) || a.lotNumber - b.lotNumber);
    if (sort === "status") sorted.sort((a, b) => LOT_STATUSES.indexOf(a.status) - LOT_STATUSES.indexOf(b.status) || a.lotNumber - b.lotNumber);
    return sorted;
  }, [lots, q, status, sort, filters, missingPrice]);

  /** dragging is on only when the list shows every lot in number order: otherwise a place on screen is not a place in the catalog */
  const canDrag = !locked && !!perms.edit && sort === "number" && !q.trim() && status === "ALL" && Object.keys(filters).length === 0 && !missingPrice;
  function onDragEnd(e: DragEndEvent) {
    setDragging(false);
    setDragGroup(0);
    if (!e.over || e.active.id === e.over.id) return;
    const target = lotsRef.current.find((l) => l.id === e.over!.id);
    if (!target) return;
    const id = String(e.active.id);
    // a chosen lot dragged while others are chosen too: all of them go
    if (selected.size > 1 && selected.has(id)) commitBlock([...selected], id, target.lotNumber);
    else commitMove(id, target.lotNumber);
  }
  const dnd = {
    sensors,
    collisionDetection: closestCenter,
    onDragStart: (e: { active: { id: string | number } }) => {
      setDragging(true);
      setDragGroup(selected.size > 1 && selected.has(String(e.active.id)) ? selected.size : 0);
    },
    onDragEnd,
    onDragCancel: () => {
      setDragging(false);
      setDragGroup(0);
    },
    autoScroll: { threshold: { x: 0.1, y: 0.2 }, acceleration: 18 },
  };
  const sortIds = visible.map((l) => l.id);

  /** "200 לוטים · 180 עם מחיר · 20 ללא מחיר" (active lots only; a combined lot is one lot) */
  const priceSummary = useMemo(() => {
    const active = lots.filter((l) => l.assignmentStatus === "ACTIVE");
    const withPrice = active.filter((l) => l.startingPrice !== null).length;
    return { total: active.length, withPrice, without: active.length - withPrice, sum: addMoney(...active.map((l) => l.startingPrice)) };
  }, [lots]);

  const statusCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of lots) m.set(l.status, (m.get(l.status) ?? 0) + 1);
    return m;
  }, [lots]);

  /** what the filter window offers: the statuses, and the consignors / categories that really appear in this catalog */
  const filterGroups = useMemo<FilterGroup[]>(() => {
    const consignors = new Map<string, string>();
    for (const l of lots) if (l.consignorId) consignors.set(l.consignorId, l.consignorName ?? l.consignorId);
    const usedCategories = new Set(lots.flatMap((l) => l.categoryIds));
    const cats = categories.filter((c) => usedCategories.has(c.id));
    return [
      { kind: "multi", key: "rev", label: "סקירת פרטים", section: "מצב הלוט", options: ITEM_REVIEW_STATUSES.map((v) => ({ value: v, label: REVIEW_FILTER_LABEL[v] })) },
      { kind: "multi", key: "ai", label: "ניתוח AI", section: "מצב הלוט", options: AI_ANALYSIS_STATUSES.map((v) => ({ value: v, label: t.aiStatus[v] })) },
      { kind: "multi", key: "comm", label: "מצב מסחרי", section: "מצב הלוט", options: COMMERCIAL_STATUSES.map((v) => ({ value: v, label: t.commercialStatus[v] })) },
      { kind: "choice", key: "notes", label: "הערות לבדיקה", section: "מצב הלוט", options: [{ value: "open", label: "עם הערות פתוחות" }, { value: "none", label: "בלי הערות פתוחות" }] },
      { kind: "choice", key: "price", label: "מחיר פתיחה", section: "מצב הלוט", options: [{ value: "with", label: "עם מחיר" }, { value: "without", label: "ללא מחיר" }] },
      { kind: "choice", key: "kind", label: "סוג לוט", section: "מצב הלוט", options: [{ value: "single", label: "ספר אחד" }, { value: "combined", label: "לוט משולב" }] },
      { kind: "choice", key: "hidden", label: "הסתרה בקטלוג", section: "מצב הלוט", options: [{ value: "yes", label: "מוסתר" }, { value: "no", label: "מוצג" }] },
      { kind: "multi", key: "type", label: "סוג פריט", section: "נתוני ספר", options: ITEM_TYPES.filter((v) => v !== "UNKNOWN").map((v) => ({ value: v, label: t.itemType[v] })) },
      ...(cats.length ? ([{ kind: "multi", key: "cats", label: "קטגוריה / מאפיין", section: "נתוני ספר", searchable: true, options: cats.map((c) => ({ value: c.id, label: c.label })) }] satisfies FilterGroup[]) : []),
      { kind: "text", key: "author", label: "מחבר", section: "נתוני ספר", placeholder: "חלק מהשם" },
      { kind: "text", key: "place", label: "מקום הדפסה", section: "נתוני ספר" },
      { kind: "text", key: "year", label: "שנת הדפסה", section: "נתוני ספר", placeholder: "כפי שנרשמה, למשל תר״ח או 1848" },
      ...(consignors.size > 1 ? ([{ kind: "multi", key: "consignors", label: "מפקיד", section: "נתונים נוספים", searchable: true, options: [...consignors].sort((a, b) => a[1].localeCompare(b[1], "he")).map(([id, name]) => ({ value: id, label: name })) }] satisfies FilterGroup[]) : []),
      { kind: "choice", key: "photos", label: "תמונות", section: "נתונים נוספים", options: [{ value: "yes", label: "עם תמונות" }, { value: "no", label: "בלי תמונות" }] },
      { kind: "flag", key: "noloc", label: "ללא מיקום במחסן", section: "נתונים נוספים" },
      { kind: "range", key: "num", label: "טווח מספרי פריט", section: "נתונים נוספים", type: "number" },
    ];
  }, [lots, categories]);

  const allChecked = visible.length > 0 && visible.every((l) => selected.has(l.id));
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  /** Enter on the quick row: ask for the consignor first, then the book is created (the window keeps the retry key) */
  function quickAdd(e: React.FormEvent) {
    e.preventDefault();
    const title = quickTitle.trim();
    if (title && asking === null) setAsking(title);
  }

  async function quickCreate(v: { title: string; consignor: { id: string; name: string }; opId: string }) {
    const r = await api<{ lot: { lotNumber: number } }>(`/api/catalogs/${catalogId}/lots`, { method: "POST", json: { title: v.title, consignorId: v.consignor.id, opId: v.opId } });
    toast.success(`נוסף ספר חדש: פריט ${r.lot.lotNumber} · ${v.title}`, { detail: `הספר נקלט גם למלאי · מפקיד: ${v.consignor.name}` });
    setQuickTitle("");
    router.refresh();
  }

  async function bulkStatus(next: LotStatus) {
    const ids = [...selected];
    try {
      await Promise.all(ids.map((id) => api(`/api/lots/${id}`, { method: "PATCH", json: { status: next } })));
      toast.success(`${ids.length} פריטים סומנו כ"${t.lotStatus[next]}"`);
      setSelected(new Set());
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      router.refresh();
    }
  }

  async function openEdit(id: string) {
    try {
      const lot = await api<{ lot: LotFormValue }>(`/api/lots/${id}`);
      setEditLot(lot.lot);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function duplicate(id: string, consignor: { id: string; name: string }) {
    const r = await api<{ lot: { lotNumber: number } }>(`/api/lots/${id}/duplicate`, { method: "POST", json: { consignorId: consignor.id } });
    toast.success(`נוסף עותק פיזי נוסף: פריט ${r.lot.lotNumber}`, { detail: `נוצר ספר מלאי חדש עם אותם פרטים, ללא תמונות · מפקיד: ${consignor.name}` });
    router.refresh();
  }

  async function setCommercial(lot: LotRow, status: CommercialStatus) {
    const ends = status === "SOLD" || status === "UNSOLD" || status === "WITHDRAWN";
    if (ends && !window.confirm(`לסמן את פריט ${lot.lotNumber} כ"${t.commercialStatus[status]}"? השיוך לקטלוג יסתיים.`)) return;
    try {
      await api(`/api/lots/${lot.id}/commercial`, { method: "POST", json: { status } });
      toast.success(`פריט ${lot.lotNumber}: ${t.commercialStatus[status]}`);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function setHidden(lot: LotRow, hidden: boolean) {
    if (hidden && !window.confirm(`להסתיר את פריט ${lot.lotNumber} · ${lot.title} מהקונים?\nאם הקטלוג מקושר לביטספיריט, הפריט יוסתר גם שם (גם בקטלוג שפורסם).`)) return;
    try {
      await api(`/api/lots/${lot.id}/hidden`, { method: "POST", json: { hidden } });
      toast.success(hidden ? `פריט ${lot.lotNumber} הוסתר` : `פריט ${lot.lotNumber} מוצג שוב`);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function remove(lot: LotRow) {
    if (!window.confirm(`להסיר את פריט ${lot.lotNumber} · ${lot.title} מהקטלוג?\nהספר, התמונות וההיסטוריה שלו נשארים במלאי (${lot.inventoryNumber}).`)) return;
    try {
      await api(`/api/lots/${lot.id}`, { method: "DELETE" });
      toast.success("הפריט הוסר מהקטלוג", { detail: `הספר ${lot.inventoryNumber} נשאר במלאי` });
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  function lotMenu(l: LotRow): MenuItems {
    const items: MenuItems = [];
    if (perms.edit) {
      items.push({ label: "עריכת פרטים", icon: <Pencil />, onSelect: () => openEdit(l.id) });
      if (l.assignmentStatus === "ACTIVE") items.push(l.hidden ? { label: "הצגת פריט מוסתר", icon: <Eye />, onSelect: () => setHidden(l, false) } : { label: "הסתרת פריט", icon: <EyeOff />, onSelect: () => setHidden(l, true) });
      if (otherCatalogs.length && l.assignmentStatus === "ACTIVE") items.push({ label: "העברה לקטלוג אחר", icon: <ArrowRightLeft />, onSelect: () => setMoveIds([l.id]) });
    }
    if (perms.commercial) {
      items.push("separator");
      if (l.assignmentStatus === "ACTIVE" && l.commercialStatus !== "OFFERED") items.push({ label: "הוצע למכירה", icon: <Gavel />, onSelect: () => setCommercial(l, "OFFERED") });
      if (l.commercialStatus !== "SOLD") items.push({ label: l.commercialStatus === "UNSOLD" ? "נמכר לאחר המכרז" : "נמכר (קונה ומחיר)", icon: <CircleCheck />, onSelect: () => setSaleFor(l) });
      if (l.assignmentStatus === "ACTIVE") {
        items.push({ label: "לא נמכר", icon: <CircleDashed />, onSelect: () => setCommercial(l, "UNSOLD") });
        items.push({ label: "הוסר ממכירה", icon: <Ban />, onSelect: () => setCommercial(l, "WITHDRAWN") });
      }
    }
    if (perms.edit && l.commercialStatus === "ASSIGNED") {
      items.push("separator");
      items.push({ label: "הסרה מהקטלוג", icon: <Trash2 />, danger: true, onSelect: () => remove(l) });
    }
    return items;
  }

  /** the lot's buttons: AI analysis and the "more" menu (same in the table and on a phone card) */
  function lotActions(l: LotRow) {
    return (
      <>
        {perms.ai && l.bookCount < 2 && l.books[0] && <AiAnalyzeButton itemId={l.books[0].itemId} inventoryNumber={l.books[0].inventoryNumber} initial={l.books[0].ai} size="sm" />}
        {perms.ai && l.bookCount > 1 && (
          <IconButton label={`ניתוח AI לפי ספר בלוט ${l.lotNumber}`} size="sm" onClick={() => setAiLot(l)}>
            <Sparkles className="text-info" />
          </IconButton>
        )}
        {(perms.edit || perms.commercial) && (
          <Menu
            trigger={(p) => (
              <IconButton label={`פעולות לפריט ${l.lotNumber}`} size="sm" {...p}>
                <MoreHorizontal />
              </IconButton>
            )}
            items={lotMenu(l)}
          />
        )}
      </>
    );
  }

  return (
    <PageBody>
      {perms.create && (
        <form onSubmit={quickAdd} className="card mb-4 flex items-center gap-2 p-2 ps-4 focus-within:border-ink/40 focus-within:ring-[3px] focus-within:ring-ink/6">
          <Library className="size-4.5 shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 flex-1 text-[13.5px] text-ink-2" data-testid="catalog-intake-note">
            ספר משויך לקטלוג רק לאחר שצולם. קולטים אותו במלאי, מצלמים, ואז מוסיפים אותו לכאן.
          </span>
          {perms.edit && (
            <Button onClick={() => setPickerOpen(true)} size="sm" icon={<Library />}>
              הוסף ספרים מהמלאי
            </Button>
          )}
        </form>
      )}

      {priceSummary.total > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]" data-testid="price-summary">
          <span>
            <span className="num font-semibold">{priceSummary.total}</span> לוטים · <span className="num font-semibold">{priceSummary.withPrice}</span> עם מחיר ·{" "}
            <span className={cn("num font-semibold", priceSummary.without > 0 && "text-warn")}>{priceSummary.without}</span> ללא מחיר
          </span>
          <span className="rounded-md bg-stone px-2.5 py-1 font-medium">
            סך מחירי הפתיחה: <span className="num font-bold" data-testid="price-total">{formatUsd(priceSummary.sum, "$0")}</span>
          </span>
          {priceSummary.without > 0 && (
            <label className="flex cursor-pointer items-center gap-1.5 text-[13px]">
              <input type="checkbox" checked={missingPrice} onChange={(e) => setMissingPrice(e.target.checked)} className="size-4 accent-[var(--color-ink)]" />
              הצג רק לוטים ללא מחיר
            </label>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 sm:order-3 sm:ms-auto sm:flex-none sm:w-60">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="סינון: מספר, שם או מחבר" className="ps-9 pe-8 [&::-webkit-search-cancel-button]:hidden" aria-label="סינון פריטים" />
          {q && (
            <button type="button" onClick={() => setQ("")} aria-label="ניקוי החיפוש" title="ניקוי החיפוש" className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:bg-stone hover:text-ink">
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <Button className="sm:hidden" icon={<SlidersHorizontal />} onClick={() => setFiltersOpen((o) => !o)} aria-expanded={filtersOpen}>
          סינון ומיון
        </Button>
        <div className={cn("w-full flex-wrap items-center gap-2 sm:order-1 sm:flex sm:w-auto", filtersOpen ? "flex" : "hidden")}>
          <Tabs
            variant="pill"
            label="סינון לפי מצב צילום"
            value={status}
            onChange={setStatus}
            items={[
              { value: "ALL", label: "הכול", count: lots.length },
              ...LOT_STATUSES.filter((s) => statusCounts.get(s) || s === status).map((s) => ({
                value: s,
                label: (
                  <span className="flex items-center gap-1.5">
                    <span className={cn("size-1.5 rounded-full", toneDot(LOT_TONE[s]))} aria-hidden />
                    {t.lotStatus[s]}
                  </span>
                ),
                count: statusCounts.get(s) ?? 0,
              })),
            ]}
          />
          <ClientFilter groups={filterGroups} values={filters} onChange={setFilters} />
          <Select value={sort} onChange={(e) => setSort(e.target.value as Sort)} className="w-full sm:w-44" aria-label="מיון">
            <option value="number">לפי מספר פריט</option>
            <option value="review">לפי מצב בדיקת פרטים (דורשים טיפול קודם)</option>
            <option value="title">לפי שם</option>
            <option value="status">לפי מצב צילום</option>
            <option value="updated">עודכנו לאחרונה</option>
          </Select>
        </div>
      </div>
      <p className="mt-2 text-[12.5px] text-muted" aria-live="polite">
        <span className="num">{visible.length}</span> מתוך <span className="num">{lots.length}</span> פריטים
      </p>

      <div className="card mt-4">
        {lots.length === 0 ? (
          <EmptyState
            icon={<BookPlus />}
            title="אין עדיין ספרים בקטלוג"
            action={
              perms.create && (
                <div className="flex gap-2">
                  <Button variant="primary" icon={<Library />} onClick={() => setPickerOpen(true)}>
                    הוסף ספרים מהמלאי
                  </Button>
                </div>
              )
            }
          >
            קולטים ספרים במלאי, מצלמים אותם, ואז מוסיפים אותם לקטלוג עם ״הוסף ספרים מהמלאי״.
          </EmptyState>
        ) : visible.length === 0 ? (
          <EmptyState title="אין פריטים התואמים לסינון" />
        ) : (
          <>
            {/* phones: one card per lot */}
            {perms.edit && locked && <p className="px-4 pt-3 text-[12px] text-muted">הקטלוג פורסם: הסדר והמחירים נעולים.</p>}
            {perms.edit && !locked && !canDrag && <p className="px-4 pt-3 text-[12px] text-muted">לשינוי הסדר בגרירה: מיון לפי מספר ובלי סינון.</p>}
            <DndContext {...dnd}>
            <SortableContext items={sortIds} strategy={verticalListSortingStrategy}>
            <ul className="divide-y divide-rule md:hidden">
              {visible.map((l) => (
                <SortRow as="li" key={l.id} id={l.id} enabled={canDrag} className={cn("relative flex gap-3 px-3 py-3", selected.has(l.id) && "bg-accent-soft/50")}>
                  <input type="checkbox" checked={selected.has(l.id)} onChange={() => toggle(l.id)} aria-label={`בחירת פריט ${l.lotNumber}`} className="relative z-10 mt-1 size-5 shrink-0 accent-[var(--color-ink)]" />
                  <span className="block size-16 shrink-0 overflow-hidden rounded-md bg-stone ring-1 ring-rule">
                    {l.thumbAssetId && <img src={`/api/assets/${l.thumbAssetId}/thumb`} alt="" loading="lazy" decoding="async" className="size-full object-cover" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start gap-2">
                      <RowHandle number={l.lotNumber} />
                      <span className="num rounded bg-stone px-1.5 text-[13px] font-semibold">{l.lotNumber}</span>
                      <Link href={`/lots/${l.id}`} className="min-w-0 flex-1 text-[14.5px] font-medium leading-snug text-ink after:absolute after:inset-0">
                        {l.title}
                      </Link>
                    </div>
                    {identLine(l) && <div className="mt-0.5 text-[12.5px] text-muted">{identLine(l)}</div>}
                    <OpenNotesBadge n={l.openNotes} className="mt-1" />
                    <ConsignorChangeBadge href={l.consignorChanges.length ? `/lots/${l.id}${l.bookCount > 1 ? `?book=${l.consignorChanges[0]}` : ""}#consignor-changes` : null} className="ms-1 mt-1" />
                    <div className="num mt-0.5 font-mono text-[11.5px] text-ink-2">
                      {l.bookCount > 1 ? `${l.bookCount} ספרים · ` : ""}
                      {l.bookCount > 1 ? l.books.map((b) => b.inventoryNumber).join(" · ") : l.inventoryNumber}
                    </div>
                    <div className="mt-2 grid grid-cols-1 gap-1.5">
                      <ReviewCell review={l.review} />
                      <div className="relative z-10 flex items-center gap-2 text-[13px]">
                        <span className="text-muted">מחיר פתיחה:</span>
                        <LotPriceCell lotId={l.id} price={l.startingPrice} version={l.priceVersion} canEdit={!!perms.price && l.assignmentStatus === "ACTIVE" && !(locked && (l.commercialStatus === "ASSIGNED" || l.commercialStatus === "OFFERED"))} locked={locked && l.assignmentStatus === "ACTIVE" && (l.commercialStatus === "ASSIGNED" || l.commercialStatus === "OFFERED")} />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <LotStatusBadge status={l.status} />
                        {l.hidden && <HiddenBadge />}
                        <CommercialStatusBadge status={l.commercialStatus} className={cn(l.assignmentStatus === "ENDED" && "opacity-70")} />
                        <span className="text-[11.5px] text-muted">
                          <span className="num">{l.photoCount}</span> תמונות
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="relative z-10 flex shrink-0 flex-col items-center gap-1">{lotActions(l)}</div>
                </SortRow>
              ))}
            </ul>
            </SortableContext>
            </DndContext>

            <DndContext {...dnd}>
            <SortableContext items={sortIds} strategy={verticalListSortingStrategy}>
            <table className="hidden w-full table-fixed text-[13.5px] md:table">
              <thead>
                <tr className="border-b border-rule text-[12.5px] text-muted">
                  <th className="w-11 ps-5 pe-1 py-3">
                    <input
                      type="checkbox"
                      aria-label="בחירת הכול"
                      checked={allChecked}
                      onChange={() => setSelected(allChecked ? new Set() : new Set(visible.map((l) => l.id)))}
                      className="size-4 accent-[var(--color-ink)]"
                    />
                  </th>
                  <th className="w-24 px-2 py-3 text-start font-medium">פריט</th>
                  <th className="px-3 py-3 text-start font-medium">ספר</th>
                  <th className="w-52 px-3 py-3 text-start font-medium">בדיקת פרטים</th>
                  <th className="w-32 px-3 py-3 text-start font-medium">צילום</th>
                  <th className="w-28 px-3 py-3 text-start font-medium">מחיר פתיחה</th>
                  <th className="w-32 px-3 py-3 text-start font-medium">מסחרי</th>
                  <th className="w-28 pe-4 ps-2 py-3" aria-label="פעולות" />
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {visible.map((l) => (
                  <SortRow
                    as="tr"
                    key={l.id}
                    id={l.id}
                    enabled={canDrag}
                    className={cn(
                      "group relative align-top transition-colors hover:bg-stone-2",
                      // rows far from the screen are not drawn until near it; while dragging they all have to be measured
                      !dragging && "[content-visibility:auto] [contain-intrinsic-size:auto_72px]",
                      selected.has(l.id) && "bg-accent-soft/50 hover:bg-accent-soft/70",
                    )}
                  >
                    <td className="relative z-10 ps-5 pe-1 py-3">
                      <input type="checkbox" checked={selected.has(l.id)} onChange={() => toggle(l.id)} aria-label={`בחירת פריט ${l.lotNumber}`} className="size-4 accent-[var(--color-ink)]" />
                    </td>
                    <td className="px-2 py-3">
                      <span className="flex items-center gap-1">
                        <RowHandle number={l.lotNumber} />
                        <span className="num text-[15px] font-semibold">{l.lotNumber}</span>
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex min-w-0 gap-3">
                        <span className="block size-12 shrink-0 overflow-hidden rounded-md bg-stone ring-1 ring-rule">
                          {l.thumbAssetId && <img src={`/api/assets/${l.thumbAssetId}/thumb`} alt="" loading="lazy" decoding="async" className="size-full object-cover" />}
                        </span>
                        <div className="min-w-0">
                          {/* stretched link: clicking anywhere on the row opens the book */}
                          <Link href={`/lots/${l.id}`} className="line-clamp-2 font-medium leading-snug text-ink after:absolute after:inset-0">
                            {l.title}
                          </Link>
                          {identLine(l) && <div className="truncate text-[12.5px] text-muted">{identLine(l)}</div>}
                          {l.hidden && <HiddenBadge className="mt-1 me-1" />}
                          <OpenNotesBadge n={l.openNotes} className="mt-1" />
                    <ConsignorChangeBadge href={l.consignorChanges.length ? `/lots/${l.id}${l.bookCount > 1 ? `?book=${l.consignorChanges[0]}` : ""}#consignor-changes` : null} className="ms-1 mt-1" />
                          <div className="break-words text-[12px] text-muted [overflow-wrap:anywhere]">
                            {l.bookCount > 1 && (
                              <span className="me-2 inline-flex items-center gap-1 rounded-md bg-accent-soft px-1.5 py-0.5 text-[11.5px] font-semibold text-accent" title="לוט משולב: כמה ספרים נמכרים יחד">
                                <Layers className="size-3" aria-hidden />
                                <span className="num">{l.bookCount}</span> ספרים
                              </span>
                            )}
                            <span className="num font-mono text-[11.5px] text-ink-2">{l.bookCount > 1 ? l.books.map((b) => b.inventoryNumber).join(" · ") : l.inventoryNumber}</span>
                            {l.consignorName && <span> · {l.consignorName}</span>}
                            {l.locationLabel && <span> · {l.locationLabel}</span>}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <ReviewCell review={l.review} />
                    </td>
                    <td className="px-3 py-3">
                      <LotStatusBadge status={l.status} />
                      <div
                        className="mt-0.5 text-[11.5px] text-muted"
                        title={PHOTO_CATEGORIES.filter((c) => l.counts[c]).map((c) => `${t.category[c]}: ${l.counts[c]}`).join(" · ") || "אין תמונות"}
                      >
                        <span className="num">{l.photoCount}</span> תמונות
                      </div>
                    </td>
                    <td className="relative z-10 px-1 py-2.5">
                      <LotPriceCell lotId={l.id} price={l.startingPrice} version={l.priceVersion} canEdit={!!perms.price && l.assignmentStatus === "ACTIVE" && !(locked && (l.commercialStatus === "ASSIGNED" || l.commercialStatus === "OFFERED"))} locked={locked && l.assignmentStatus === "ACTIVE" && (l.commercialStatus === "ASSIGNED" || l.commercialStatus === "OFFERED")} />
                    </td>
                    <td className="px-3 py-3">
                      <CommercialStatusBadge status={l.commercialStatus} className={cn(l.assignmentStatus === "ENDED" && "opacity-70")} />
                    </td>
                    <td className="relative z-10 pe-4 ps-2 py-2.5">
                      <div className="flex items-center justify-end gap-1">{lotActions(l)}</div>
                    </td>
                  </SortRow>
                ))}
              </tbody>
            </table>
            </SortableContext>
            </DndContext>
          </>
        )}
      </div>

      {dragGroup > 1 && (
        <div className="pointer-events-none fixed inset-x-0 top-20 z-40 mx-auto w-fit rounded-full bg-ink px-4 py-1.5 text-[13px] text-paper shadow-pop" data-testid="drag-group-chip">
          מעבירים <span className="num font-semibold">{dragGroup}</span> פריטים יחד
        </div>
      )}
      {selected.size > 0 && (
        <div className="animate-pop fixed inset-x-0 bottom-6 z-30 mx-auto flex w-fit max-w-[calc(100vw-2rem)] flex-wrap items-center gap-2 rounded-xl bg-ink py-2 pe-2 ps-4 text-[13.5px] text-paper shadow-pop ring-1 ring-white/10">
          <span>
            נבחרו <span className="num font-semibold">{selected.size}</span> פריטים
          </span>
          {perms.status && (
            <select
              className="h-8 rounded-md border border-white/15 bg-white/8 px-2 text-[13px] text-paper"
              value=""
              onChange={(e) => e.target.value && bulkStatus(e.target.value as LotStatus)}
              aria-label="שינוי מצב לפריטים שנבחרו"
            >
              <option value="">שינוי מצב…</option>
              {LOT_STATUSES.map((s) => (
                <option key={s} value={s} className="text-ink">
                  {t.lotStatus[s]}
                </option>
              ))}
            </select>
          )}
          {perms.assign && selected.size >= 2 && (
            <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<Layers />} onClick={() => setMergeOpen(true)}>
              איחוד ללוט
            </Button>
          )}
          {perms.edit && (
            <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<UserRound />} onClick={() => setConsignorFor(lots.filter((l) => selected.has(l.id)).flatMap((l) => l.books.map((b) => b.itemId)))} data-testid="bulk-consignor">
              שיוך למפקיד
            </Button>
          )}
          {perms.edit && !locked && (
            <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<ListOrdered />} onClick={() => setPlaceIds([...selected])} data-testid="bulk-move-place">
              העברה למקום
            </Button>
          )}
          {perms.edit && otherCatalogs.length > 0 && (
            <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<ArrowRightLeft />} onClick={() => setMoveIds([...selected])}>
              העברה לקטלוג אחר
            </Button>
          )}
          {perms.edit && (
            <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<Trash2 />} onClick={() => setRemoveIds([...selected])}>
              הסרה מהקטלוג
            </Button>
          )}
          <IconButton label="ניקוי בחירה" size="sm" className="text-white/60 hover:bg-white/10 hover:text-white" onClick={() => setSelected(new Set())}>
            <X />
          </IconButton>
        </div>
      )}

      <Dialog open={!!aiLot} onClose={() => setAiLot(null)} title={aiLot ? `ניתוח AI - לוט ${aiLot.lotNumber}` : ""} description="בחרו את הספר לניתוח. הניתוח הוא של הספר עצמו ונשמר אצלו; הוא לא משנה את התיאור המשותף של הלוט." width="md">
        <ul className="divide-y divide-rule rounded-lg border border-rule">
          {aiLot?.books.map((b, i) => (
            <li key={b.itemId} className="flex items-center gap-3 px-3.5 py-2.5 text-[13.5px]">
              <span className="num w-5 text-center font-semibold text-muted">{i + 1}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{b.title}</span>
                <span className="num font-mono text-[11.5px] text-muted">{b.inventoryNumber}</span>
              </span>
              <AiAnalyzeButton itemId={b.itemId} inventoryNumber={b.inventoryNumber} initial={b.ai} />
            </li>
          ))}
        </ul>
        <div className="mt-5">
          <Button onClick={() => setAiLot(null)}>סגירה</Button>
        </div>
      </Dialog>
      {saleFor && <RecordSaleDialog open onClose={() => setSaleFor(null)} lotId={saleFor.id} lotLabel={`פריט ${saleFor.lotNumber} · ${saleFor.title}`} afterAuction={saleFor.commercialStatus === "UNSOLD"} />}
      <MergeLotsDialog
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        catalogId={catalogId}
        lots={lots.filter((l) => selected.has(l.id))}
        onDone={() => setSelected(new Set())}
      />
      <AddFromInventoryDialog open={pickerOpen} onClose={() => setPickerOpen(false)} catalogId={catalogId} catalogLabel={catalogLabel} />
      <RemoveLotsDialog catalogId={catalogId} ids={removeIds} lots={lots} onClose={() => setRemoveIds(null)} onDone={() => setSelected(new Set())} />
      <QuickBookDialog
        open={asking !== null}
        initialTitle={asking ?? ""}
        onClose={() => {
          setAsking(null);
          requestAnimationFrame(() => quickRef.current?.focus());
        }}
        onConfirm={quickCreate}
        hint={<>הספר ייווצר במלאי וישויך אוטומטית לקטלוג {catalogLabel}.</>}
        confirmLabel="הוספה לקטלוג"
      />
      <ConsignorPickDialog
        open={dupFor !== null}
        onClose={() => setDupFor(null)}
        heading="עותק פיזי נוסף"
        description={dupFor ? <>ייווצר ספר מלאי חדש עם הפרטים של פריט {dupFor.lotNumber} · {dupFor.title}. המפקיד של העותק החדש נבחר בנפרד.</> : undefined}
        confirmLabel="יצירת העותק"
        onConfirm={(c) => duplicate(dupFor!.id, c)}
      />
      <LotFormDialog open={formOpen} onClose={() => setFormOpen(false)} catalogId={catalogId} />
      {editLot && <LotFormDialog open onClose={() => setEditLot(null)} catalogId={catalogId} initial={editLot} />}
      <BulkConsignorDialog itemIds={consignorFor} onClose={() => setConsignorFor(null)} onDone={() => setSelected(new Set())} />
      <MoveToPlaceDialog catalogId={catalogId} ids={placeIds} lots={lots} onClose={() => setPlaceIds(null)} onDone={() => setSelected(new Set())} />
      <MoveLotsDialog ids={moveIds} onClose={() => setMoveIds(null)} catalogs={otherCatalogs} onDone={() => setSelected(new Set())} />
    </PageBody>
  );
}

const RowCtx = createContext<{ s: ReturnType<typeof useSortable>; enabled: boolean } | null>(null);

/** a row (table row or phone card) that can be dragged to another place when `enabled` */
function SortRow({ as, id, enabled, className, children }: { as: "li" | "tr"; id: string; enabled: boolean; className?: string; children: React.ReactNode }) {
  const s = useSortable({ id, disabled: !enabled });
  const Tag = as as "li";
  return (
    <RowCtx.Provider value={{ s, enabled }}>
      <Tag ref={s.setNodeRef as never} style={{ transform: CSS.Transform.toString(s.transform), transition: s.transition }} className={cn(className, s.isDragging && "z-20 bg-paper opacity-90 shadow-pop ring-1 ring-rule-strong")}>
        {children}
      </Tag>
    </RowCtx.Provider>
  );
}

/** the grip of a row: only this part starts a drag, so clicking the row still opens the book */
function RowHandle({ number }: { number: number }) {
  const c = useContext(RowCtx);
  if (!c?.enabled) return null;
  return (
    <button
      type="button"
      ref={c.s.setActivatorNodeRef}
      {...c.s.attributes}
      {...c.s.listeners}
      aria-label={`גרירת פריט ${number} למקום אחר`}
      title="גררו למקום אחר בקטלוג"
      className="relative z-10 -ms-1 flex size-7 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted hover:bg-stone hover:text-ink active:cursor-grabbing"
    >
      <GripVertical className="size-4" aria-hidden />
    </button>
  );
}

function MoveLotsDialog({
  ids,
  onClose,
  catalogs,
  onDone,
}: {
  ids: string[] | null;
  onClose: () => void;
  catalogs: { id: string; number: string; name: string; house?: string }[];
  onDone: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [target, setTarget] = useState(catalogs[0]?.id ?? "");
  const [busy, setBusy] = useState(false);

  async function move() {
    if (!ids) return;
    setBusy(true);
    try {
      for (const id of ids) await api(`/api/lots/${id}/move`, { method: "POST", json: { catalogId: target } });
      toast.success(`${ids.length} ספרים שויכו לקטלוג היעד`, { detail: "השיוך הקודם נשמר בהיסטוריה; התמונות והמיקום במחסן לא השתנו." });
      onDone();
      onClose();
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={!!ids}
      onClose={onClose}
      title="העברת פריטים לקטלוג אחר"
      description="השיוך הנוכחי יסתיים (״הוסר ממכירה״) ויישמר בהיסטוריה. הספרים יקבלו את המספרים הפנויים הבאים בקטלוג היעד, עם כל התמונות שלהם."
      width="sm"
    >
      <Field label="קטלוג יעד">
        {(p) => (
          <Select {...p} value={target} onChange={(e) => setTarget(e.target.value)}>
            {catalogs.map((c) => (
              <option key={c.id} value={c.id}>
                {c.house ? `${c.house} · ` : ""}
                {c.number} · {c.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div className="mt-6 flex gap-2">
        <Button variant="primary" loading={busy} onClick={move} disabled={!target}>
          העברת {ids?.length ?? 0} פריטים
        </Button>
        <Button onClick={onClose}>ביטול</Button>
      </div>
    </Dialog>
  );
}

/**
 * The chosen lots go to one place of the catalog together: they take the places from the number asked for, in the order they
 * have now, and every other lot closes up around them. One request, all or nothing.
 */
function MoveToPlaceDialog({ catalogId, ids, lots, onClose, onDone }: { catalogId: string; ids: string[] | null; lots: LotRow[]; onClose: () => void; onDone: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [place, setPlace] = useState("");
  const [busy, setBusy] = useState(false);
  const chosen = useMemo(() => lots.filter((l) => ids?.includes(l.id)).sort((a, b) => a.lotNumber - b.lotNumber), [lots, ids]);
  const to = Number.parseInt(place, 10);
  const valid = Number.isInteger(to) && to >= 1;
  const result = useMemo(() => {
    if (!valid || !chosen.length) return null;
    const changes = applyBlockMove(lots, chosen.map((l) => l.id), to);
    const now = chosen.map((l) => changes.get(l.id) ?? l.lotNumber);
    return { from: Math.min(...now), until: Math.max(...now), same: changes.size === 0, others: changes.size - chosen.filter((l) => changes.has(l.id)).length };
  }, [lots, chosen, to, valid]);

  async function run() {
    if (!ids || !valid) return;
    setBusy(true);
    try {
      await api(`/api/catalogs/${catalogId}/lots/move-many`, { method: "POST", json: { lots: chosen.map((l) => ({ lotId: l.id, number: l.lotNumber })), toNumber: to } });
      toast.success(`${chosen.length} פריטים הועברו למקום ${result?.from}`, { detail: "המספרים של שאר הפריטים התעדכנו. השינוי יישלח לביטספיריט בעוד רגע." });
      onDone();
      onClose();
      setPlace("");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  const list = chosen.map((l) => l.lotNumber);
  return (
    <Dialog open={!!ids} onClose={onClose} title={`העברת ${chosen.length} פריטים למקום אחר`} description="הפריטים שנבחרו יעברו יחד, לפי הסדר שיש להם עכשיו, ושאר הפריטים יזוזו בהתאם." width="sm">
      <p className="text-[13px] leading-relaxed text-muted">
        נבחרו הפריטים: <span className="num font-medium text-ink">{list.length > 12 ? `${list.slice(0, 12).join(", ")} ועוד ${list.length - 12}` : list.join(", ")}</span>
      </p>
      <Field label="המקום החדש (המספר שבו יתחיל הפריט הראשון מהם)" className="mt-4">
        {(p) => <Input {...p} type="number" min={1} inputMode="numeric" value={place} onChange={(e) => setPlace(e.target.value)} autoFocus data-testid="move-place-input" />}
      </Field>
      {result && (
        <p className="mt-3 rounded-md bg-accent-soft/50 px-3 py-2 text-[13px] leading-relaxed" data-testid="move-place-preview">
          {result.same ? "הפריטים כבר נמצאים במקום הזה." : <>הפריטים יהיו במקומות <span className="num font-semibold">{result.from}</span>{result.until !== result.from && <>–<span className="num font-semibold">{result.until}</span></>}, ו-<span className="num font-semibold">{result.others}</span> פריטים נוספים יקבלו מספר חדש.</>}
        </p>
      )}
      <div className="mt-5 flex gap-2">
        <Button variant="primary" loading={busy} onClick={run} disabled={!valid || !result || result.same}>
          העברה
        </Button>
        <Button onClick={onClose}>ביטול</Button>
      </div>
    </Dialog>
  );
}

/** Removing items from a catalog never deletes the books: one confirmation, one request, a per-item report. */
function RemoveLotsDialog({ catalogId, ids, lots, onClose, onDone }: { catalogId: string; ids: string[] | null; lots: LotRow[]; onClose: () => void; onDone: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const chosen = lots.filter((l) => ids?.includes(l.id));

  async function run() {
    if (!ids) return;
    setBusy(true);
    try {
      const r = await api<{ done: string[]; failed: { lotId: string; message: string }[] }>(`/api/catalogs/${catalogId}/lots/bulk-remove`, { method: "POST", json: { lotIds: ids } });
      if (r.failed.length) toast.warning(`${r.done.length} הוסרו · ${r.failed.length} לא הוסרו`, { detail: r.failed.slice(0, 2).map((f) => f.message).join(" · ") });
      else toast.success(`${r.done.length} פריטים הוסרו מהקטלוג`, { detail: "הספרים והתמונות נשארו במלאי" });
      onDone();
      onClose();
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={!!ids} onClose={onClose} title={`הסרת ${chosen.length} פריטים מהקטלוג`} width="sm">
      <p className="text-[13.5px] leading-relaxed">
        הפריטים יוסרו מהקטלוג בלבד. <b>הספרים, התמונות והמיקום במחסן נשארים במלאי.</b> פריטים שיש להם מצב מסחרי (הוצע / נמכר) לא יוסרו.
      </p>
      <div className="mt-5 flex gap-2">
        <Button variant="danger" loading={busy} onClick={run}>
          הסרה מהקטלוג
        </Button>
        <Button onClick={onClose}>ביטול</Button>
      </div>
    </Dialog>
  );
}
