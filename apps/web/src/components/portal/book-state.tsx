import { cn } from "@/lib/cn";
import type { PortalBookState } from "@/server/services/consignor-portal";

const STATE: Record<Exclude<PortalBookState, "none">, { label: string; cls: string }> = {
  draft: { label: "טיוטה שטרם נשלחה", cls: "bg-warn-soft text-warn" },
  submitted: { label: "נשלח לאישור", cls: "bg-accent-soft text-accent-2" },
  in_review: { label: "בבדיקה", cls: "bg-info-soft text-info" },
  approved: { label: "השינויים אושרו", cls: "bg-green-soft text-green-2" },
  partially_approved: { label: "אושר חלקית", cls: "bg-green-soft text-green-2" },
  rejected: { label: "השינויים לא אושרו", cls: "bg-danger-soft text-danger" },
};

/** The consignor's own state of a book (draft / sent / decided), in plain words. */
export function BookStateChip({ state, className }: { state: PortalBookState; className?: string }) {
  if (state === "none") return null;
  const s = STATE[state];
  return <span className={cn("inline-flex h-6 items-center whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium", s.cls, className)}>{s.label}</span>;
}
