"use client";

import { useState } from "react";
import { ClipboardList } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import type { ReviewNoteDto } from "@/server/services/review-notes";
import { ReviewNotesPanel } from "./review-notes-panel";

/* "הערות לבדיקה" among the statuses at the top of a book's page. */
export function ReviewNotesButton(props: { itemId: string; initial: ReviewNoteDto[]; canAdd: boolean; canResolve: boolean }) {
  const [open, setOpen] = useState(false);
  const waiting = props.initial.filter((n) => n.status === "OPEN").length;
  return (
    <>
      {/* a tag like the statuses beside it: nearly invisible while nothing waits, a number when something does */}
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className={cn(
          "inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[12px] font-medium leading-none transition-colors",
          waiting > 0 ? "border-rule bg-paper pe-1 text-ink shadow-card hover:bg-stone-2" : "border-dashed border-rule text-muted hover:bg-stone hover:text-ink",
        )}
        data-testid="review-notes-button"
        data-open-notes={waiting}
      >
        <ClipboardList className={cn("size-3.5", waiting > 0 && "text-warn")} aria-hidden />
        {waiting === 0 ? "הערות" : waiting === 1 ? "הערה לבדיקה" : "הערות לבדיקה"}
        {waiting > 0 && <span className="num inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10.5px] font-semibold text-paper">{waiting}</span>}
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} width="lg" title="הערות לבדיקה">
        <ReviewNotesPanel {...props} />
      </Dialog>
    </>
  );
}
