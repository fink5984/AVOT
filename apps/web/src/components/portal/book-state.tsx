import { cn } from "@/lib/cn";
import type { PortalBookState } from "@/server/services/consignor-portal";

/**
 * The state of a book's catalog details, in plain words, on every book (list and cards): "מאושר" or "ממתין לאישור". The book
 * itself carries it - a change by the consignor or by the staff returns an approved book to waiting - so it is always shown.
 * An older request that is still with the staff says so.
 */
export function BookStateChip({ state, approved = false }: { state: PortalBookState; approved?: boolean }) {
  const s = approved
    ? { label: "מאושר", cls: "bg-green-soft text-green-2" }
    : state === "submitted"
      ? { label: "נשלח לאישור צוות אבות", cls: "bg-accent-soft text-accent-2" }
      : state === "in_review"
        ? { label: "בבדיקה", cls: "bg-info-soft text-info" }
        : { label: "ממתין לאישור", cls: "bg-warn-soft text-warn" };
  return (
    <span className={cn("inline-flex h-6 items-center whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium", s.cls)} data-testid="portal-book-state" data-approved={approved ? "1" : "0"}>
      {s.label}
    </span>
  );
}
