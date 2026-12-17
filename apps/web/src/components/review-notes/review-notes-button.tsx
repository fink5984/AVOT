"use client";

import { useState } from "react";
import { ClipboardList } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import type { ReviewNoteDto } from "@/server/services/review-notes";
import { ReviewNotesPanel } from "./review-notes-panel";

/* "הערות לבדיקה" at the top of a book's page: quiet while nothing is open, red with their number while something is. */
export function ReviewNotesButton(props: { itemId: string; initial: ReviewNoteDto[]; canAdd: boolean; canResolve: boolean }) {
  const [open, setOpen] = useState(false);
  const waiting = props.initial.filter((n) => n.status === "OPEN").length;
  return (
    <>
      <Button
        variant="ghost"
        icon={<ClipboardList />}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className={cn(waiting > 0 && "bg-danger-soft text-danger hover:bg-danger-soft")}
        data-testid="review-notes-button"
        data-open-notes={waiting}
      >
        הערות
        {waiting > 0 && <span className="num ms-1 inline-flex min-w-5 items-center justify-center rounded-full bg-danger px-1.5 text-[11.5px] font-semibold leading-5 text-paper">{waiting}</span>}
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} width="lg" title="הערות לבדיקה">
        <ReviewNotesPanel {...props} />
      </Dialog>
    </>
  );
}
