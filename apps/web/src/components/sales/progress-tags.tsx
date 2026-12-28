import { Badge, type Tone } from "@/components/ui/badge";
import { cn } from "@/lib/cn";

/**
 * The way of a sold lot in a few tags: what was done is green with a check, what is waiting next is amber, what comes
 * after is grey. Payment, release to picking, packing, shipping - one glance says where the lot stands.
 */
export interface ProgressInput {
  /** NONE | UNPAID | PARTIAL | PAID | UNKNOWN | HIDDEN (warehouse staff do not see money) */
  financial: string;
  released: boolean;
  stage: string;
  legacy?: boolean;
  /** released before it was paid */
  releasedUnpaid?: boolean;
}

interface Step {
  key: string;
  label: string;
  done: boolean;
  /** a state between waiting and done (paid in part) */
  partial?: boolean;
}

const AFTER_PICK = ["PICKED", "PACKED", "SHIPPED", "DELIVERED"];
const AFTER_PACK = ["PACKED", "SHIPPED", "DELIVERED"];
const GONE = ["SHIPPED", "DELIVERED"];

export function stepsOf(p: ProgressInput): Step[] {
  const steps: Step[] = [];
  // release to picking happens by itself after the sale, so it is no tag: picking and packing are two separate steps
  steps.push({ key: "picked", label: AFTER_PICK.includes(p.stage) ? "לוקט" : "ליקוט", done: AFTER_PICK.includes(p.stage) });
  steps.push({ key: "packed", label: AFTER_PACK.includes(p.stage) ? "נארז" : "אריזה", done: AFTER_PACK.includes(p.stage) });
  steps.push({ key: "shipped", label: p.stage === "DELIVERED" ? "נמסר" : GONE.includes(p.stage) ? "נשלח" : "משלוח", done: GONE.includes(p.stage) });
  // payment is a tag of its own, shown below the way of the book (picking, packing, shipping); shipping waits for it (an old sale and warehouse staff have no payment tag)
  if (!p.legacy && p.financial !== "HIDDEN") {
    steps.push({ key: "paid", label: p.financial === "PAID" ? "שולם" : p.financial === "PARTIAL" ? "שולם חלקית" : "ממתין לתשלום", done: p.financial === "PAID", partial: p.financial === "PARTIAL" });
  }
  return steps;
}

/**
 * `onAdvance`: when given, the picking tag is a button (confirm the books were picked / packed without the handheld).
 * It is clickable only while the lot waits for picking or packing. `onShip`: the shipping tag opens the shipment preparation.
 */
export function ProgressTags({ className, onAdvance, onShip, ...p }: ProgressInput & { className?: string; onAdvance?: () => void; onShip?: () => void }) {
  const all = stepsOf(p);
  const steps = all.filter((x) => x.key !== "paid");
  const pay = all.find((x) => x.key === "paid");
  const next = steps.findIndex((x) => !x.done);
  return (
    <div className={cn("flex flex-col items-start gap-1", className)} data-testid="progress-tags">
      <div className="flex flex-wrap items-center gap-1">
      {steps.map((s, i) => {
        const tone: Tone = s.done ? "green" : i === next ? "warn" : "neutral";
        if (onAdvance && !s.done && ((s.key === "picked" && p.stage === "AWAITING_PICK") || (s.key === "packed" && p.stage === "PICKED"))) {
          const title = s.key === "picked" ? "לחיצה: אישור שהספרים לוקטו" : "לחיצה: אישור שהספרים נארזו";
          return (
            <button key={s.key} type="button" onClick={onAdvance} title={title} aria-label={title} className="rounded-full ring-accent focus-visible:outline-none focus-visible:ring-2 hover:opacity-80">
              <Badge tone={tone} dot={false} className="cursor-pointer">
                {s.label} ›
              </Badge>
            </button>
          );
        }
        if (onShip && s.key === "shipped" && !s.done) {
          return (
            <button key={s.key} type="button" onClick={onShip} title="לחיצה: הכנה למשלוח" aria-label="הכנה למשלוח" className="rounded-full hover:opacity-80 focus-visible:outline-none focus-visible:ring-2">
              <Badge tone={tone} dot={false} className="cursor-pointer">
                {s.label} ›
              </Badge>
            </button>
          );
        }
        return (
          <Badge key={s.key} tone={tone} dot={false} className={cn(!s.done && i !== next && "opacity-60")}>
            {s.done ? "✓ " : ""}
            {s.label}
          </Badge>
        );
      })}
      </div>
      {pay && (
        <Badge tone={pay.done ? "green" : "warn"} dot={false}>
          {pay.done ? "✓ " : ""}
          {pay.label}
        </Badge>
      )}
    </div>
  );
}
