"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { BookUp, Camera, Gavel, Library, MapPin, MoreHorizontal, PackageOpen, Pencil, Printer, Tag, Trash2 } from "lucide-react";
import type { CommercialStatus, PhysicalStatus } from "@avot/shared";
import { IconButton, IconButtonLink } from "@/components/ui/button";
import { ObjectPhotosButton } from "@/components/capture/object-photos-button";
import { addObjectPhotos } from "@/lib/capture/object-upload";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { AssignDialog } from "@/components/inventory/assign-dialog";
import { ItemFormDialog, type ItemFormValue } from "@/components/inventory/item-form-dialog";
import { LocationDialog } from "@/components/warehouse/location-dialog";
import { DeleteDialog } from "@/components/deletion/delete-dialog";
import { api, errorMessage } from "@/lib/api";
import { OPEN_DETAILS_EVENT } from "@/lib/item-events";
import { usePrintLabels } from "@/lib/print";
import { AiAnalyzeButton, type AiButtonState } from "@/components/ai/ai-button";
import { LegacySaleDialog } from "@/components/sales/legacy-sale-dialog";

export interface ItemActionsSubject {
  /** the signed-in user: set on the item page, where object photos can be added */
  uploaderId?: string;
  id: string;
  inventoryNumber: string;
  title: string;
  physicalStatus: PhysicalStatus;
  commercialStatus: CommercialStatus;
  hasLocation: boolean;
  /** null: not assigned · "active": assigned to a catalog the user can see · "hidden": another house */
  assignment: "active" | "hidden" | null;
  hasOpenPick?: boolean;
  /** where the camera icon goes (default: the capture screen of this book) */
  captureHref?: string;
  /** full details for "עריכה"; the book page passes them, a table row loads them when the pencil is clicked */
  edit?: ItemFormValue;
  /** the AI analysis state (item.aiStatus …); the AI button is shown when given and permitted */
  ai?: AiButtonState;
  /** prefilled approver email of the re-analysis dialog (the current user, when they are a manager) */
  approverEmail?: string;
  /** why "sold in the old system" is not possible for this book (explained on click); null when possible */
  legacyBlock?: string | null;
  /** photography not complete: why the book cannot be assigned to a catalog (the sentence); null = it can */
  photoGate?: string | null;
}

export interface ItemActionsPerms {
  capture: boolean;
  label: boolean;
  assign: boolean;
  relocate: boolean;
  edit?: boolean;
  fulfil?: boolean;
  delete?: boolean;
  pick?: boolean;
  /** start an AI analysis */
  ai?: boolean;
  /** mark the book as sold in the old system (book page menu) */
  legacy?: boolean;
}

/** The same service as the phone scanner's "הוצאה זמנית / הוצאה סופית", also used by the bulk bar of the table. */
export function useItemCheckout() {
  const router = useRouter();
  const toast = useToast();
  return useCallback(
    async (kind: "TEMP" | "FINAL", ids: string[], after?: () => void) => {
      if (kind === "FINAL" && !window.confirm(`הוצאה סופית של ${ids.length} ספרים? הם יסומנו כנשלחו. פעולה זו אפשרית רק לספרים שנמכרו.`)) return;
      try {
        const r = await api<{ done: string[]; skipped: { itemId: string; message: string }[] }>("/api/inventory/bulk-checkout", { method: "POST", json: { itemIds: ids, kind } });
        if (r.skipped.length) toast.warning(`${r.done.length} הוצאו · ${r.skipped.length} לא`, { detail: r.skipped.slice(0, 2).map((s) => s.message).join(" · ") });
        else toast.success(kind === "TEMP" ? (ids.length === 1 ? "הספר הוצא זמנית — יש להחזירו למדף" : `${r.done.length} ספרים הוצאו זמנית — יש להחזירם למדף`) : `${r.done.length} ספרים הוצאו סופית`);
        after?.();
        router.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [router, toast],
  );
}

/**
 * The one set of per-book actions, in the inventory table and at the top of the book page: photograph, AI analysis,
 * print the label (one click, the shop's printer), assign to a catalog, change location (warehouse → column →
 * shelf), edit, and the rest in a menu. Same logic and same permissions everywhere; only the density differs.
 */
export function InventoryItemActions({ subject, perms, context }: { subject: ItemActionsSubject; perms: ItemActionsPerms; context: "table" | "page" }) {
  const router = useRouter();
  const toast = useToast();
  const print = usePrintLabels();
  const checkout = useItemCheckout();
  const [assign, setAssign] = useState(false);
  const [move, setMove] = useState(false);
  const [edit, setEdit] = useState<ItemFormValue | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [del, setDel] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const size = context === "table" ? "sm" : "md";
  async function addObjects(files: FileList) {
    const { added, skipped } = await addObjectPhotos(files, { userId: subject.uploaderId!, lotId: subject.id, catalogId: subject.id, label: subject.inventoryNumber });
    if (skipped.length) toast.warning(`רק קובצי JPEG, PNG או WebP נתמכים. דולגו: ${skipped.join(", ")}`);
    if (added) toast.success(`${added} תמונות נוספו`, { detail: "הסרת הרקע תתחיל אחרי \"סיום פריט\"." });
  }
  const sold = subject.commercialStatus === "SOLD" || subject.physicalStatus === "SHIPPED";

  /** every deliberate click prints a label: no lock on the button (a retry of the SAME request is deduplicated by its key on the server) */
  async function printLabel() {
    await print([{ type: "BOOK", id: subject.id }], { what: `תווית ${subject.inventoryNumber}` });
  }

  /** the book page passes the details; a table row loads them on demand */
  async function openEdit() {
    // on the book page the pencil opens the page's one details window (the same one as "פרטי הספר המלאים")
    if (context === "page") {
      window.dispatchEvent(new Event(OPEN_DETAILS_EVENT));
      return;
    }
    if (subject.edit) return setEdit(subject.edit);
    if (loadingEdit) return;
    setLoadingEdit(true);
    try {
      const { item: i } = await api<{ item: ItemFormValue & { consignor: { id: string; name: string } | null } }>(`/api/inventory/${subject.id}`);
      setEdit({
        id: i.id,
        inventoryNumber: i.inventoryNumber,
        title: i.title,
        subtitle: i.subtitle,
        author: i.author,
        printPlace: i.printPlace,
        printYear: i.printYear,
        publisher: i.publisher,
        bibliographicNotes: i.bibliographicNotes,
        internalNotes: i.internalNotes,
        conditionNotes: i.conditionNotes,
        heightMm: i.heightMm,
        widthMm: i.widthMm,
        depthMm: i.depthMm,
        sizeCategory: i.sizeCategory,
        consignor: i.consignor ? { id: i.consignor.id, name: i.consignor.name } : null,
        barcode: i.barcode,
      });
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setLoadingEdit(false);
    }
  }

  async function requestPick() {
    const reason = window.prompt("סיבת ההוצאה מהמחסן (למשל: צילום חוזר, תצוגה, נמכר מחוץ לקטלוג)");
    if (!reason?.trim()) return;
    try {
      await api(`/api/inventory/${subject.id}/pick`, { method: "POST", json: { reason: reason.trim() } });
      toast.success("נוצרה משימת ליקוט");
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const menu: (MenuItem | "separator")[] = [];
  if (context === "table") menu.push({ label: "פתיחה והיסטוריה", icon: <Library />, onSelect: () => router.push(`/inventory/${subject.id}`) });
  if (perms.label) menu.push({ label: "תווית להדפסה ידנית (PDF / ZPL)", icon: <Tag />, onSelect: () => router.push(`/labels/books?ids=${subject.id}`) });
  if (perms.relocate && subject.hasLocation) menu.push({ label: "הוצאה זמנית מהמדף", icon: <BookUp />, onSelect: () => void checkout("TEMP", [subject.id]) });
  if (perms.fulfil && subject.commercialStatus === "SOLD") menu.push({ label: "הוצאה סופית (נשלח)", icon: <BookUp />, onSelect: () => void checkout("FINAL", [subject.id]) });
  if (context === "page" && perms.pick && !subject.hasOpenPick && subject.physicalStatus !== "SHIPPED") menu.push({ label: "משימת ליקוט ידנית", icon: <PackageOpen />, onSelect: () => void requestPick() });
  if (context === "page" && perms.legacy) {
    menu.push({ label: "סמן כנמכר במערכת הישנה", icon: <Gavel />, onSelect: () => (subject.legacyBlock ? toast.warning("לא ניתן לסמן את הספר כנמכר במערכת הישנה", { detail: subject.legacyBlock }) : setLegacy(true)) });
  }
  if (perms.delete) {
    if (menu.length) menu.push("separator");
    menu.push({ label: "מחיקה (לסל המחזור)", icon: <Trash2 />, danger: true, onSelect: () => setDel(true) });
  }

  return (
    <>
      <div className="flex items-center gap-0.5" role="group" aria-label={`פעולות לספר ${subject.inventoryNumber}`}>
        {perms.capture && (
          <IconButtonLink href={subject.captureHref ?? `/capture/${subject.id}`} label={`צילום ${subject.inventoryNumber}`} size={size}>
            <Camera className="text-accent" />
          </IconButtonLink>
        )}
        {perms.capture && context === "page" && subject.uploaderId && (
          <ObjectPhotosButton
            iconLabel={`תמונות חפצים ${subject.inventoryNumber}`}
            onFiles={(files) => void addObjects(files)}
          />
        )}
        {perms.label && (
          <IconButton label={`הדפסת תווית ${subject.inventoryNumber}`} size={size} onClick={() => void printLabel()}>
            <Printer />
          </IconButton>
        )}
        {perms.assign && !sold && (
          <IconButton label={subject.photoGate ?? (subject.assignment ? "שינוי שיוך לקטלוג" : "שייך לקטלוג")} size={size} disabled={!!subject.photoGate} onClick={() => setAssign(true)} data-photo-gate={subject.photoGate ? "1" : undefined}>
            <Gavel />
          </IconButton>
        )}
        {perms.relocate && (
          <IconButton label="שנה מיקום" size={size} onClick={() => setMove(true)}>
            <MapPin />
          </IconButton>
        )}
        {/* AI, then the book details it fills (pencil) as the last button */}
        {perms.ai && subject.ai && <AiAnalyzeButton itemId={subject.id} inventoryNumber={subject.inventoryNumber} initial={subject.ai} size={size} defaultApproverEmail={subject.approverEmail} showReason={context === "page"} />}
        {perms.edit && (
          <IconButton label={`עריכת פרטי הספר ${subject.inventoryNumber}`} size={size} disabled={loadingEdit} onClick={() => void openEdit()}>
            <Pencil />
          </IconButton>
        )}
        {menu.length > 0 && (
          <Menu
            trigger={(p) => (
              <IconButton label={`פעולות נוספות ל-${subject.inventoryNumber}`} size={size} {...p}>
                <MoreHorizontal />
              </IconButton>
            )}
            items={menu}
          />
        )}
      </div>
      {assign && <AssignDialog open onClose={() => setAssign(false)} items={[{ id: subject.id, inventoryNumber: subject.inventoryNumber, title: subject.title }]} />}
      {move && <LocationDialog open onClose={() => setMove(false)} items={[{ id: subject.id, inventoryNumber: subject.inventoryNumber, title: subject.title }]} />}
      {legacy && <LegacySaleDialog open onClose={() => setLegacy(false)} itemId={subject.id} />}
      {edit && <ItemFormDialog open onClose={() => setEdit(null)} initial={edit} />}
      {del && <DeleteDialog kind="books" open ids={[subject.id]} onClose={() => setDel(false)} onDone={() => (context === "page" ? router.push("/inventory") : router.refresh())} />}
    </>
  );
}
