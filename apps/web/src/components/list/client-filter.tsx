"use client";

import { useMemo, useState } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { chipsOf, GroupEditor, paramsOf, sectionsOf, type FilterGroup } from "./list-controls";

/**
 * The same filter window as the inventory's ("סינון": groups, any of the values inside a group, all the groups together,
 * chips for what is active), for a list that is ALREADY in the browser (the lots of a catalog): the values live in the
 * state of the screen instead of in the address, and the screen filters its rows itself.
 * `values` has the same shape as the address parameters: a group's key -> "a,b" (multi), one value, text, "1" (flag),
 * `<key>From` / `<key>To` (range).
 */
export function ClientFilter({
  groups,
  values,
  onChange,
  extra,
}: {
  groups: FilterGroup[];
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  /** more things "reset all" should also be told about (the screen's own search box) */
  extra?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const chips = useMemo(() => chipsOf(groups, new URLSearchParams(values)), [groups, values]);
  const sections = useMemo(() => sectionsOf(groups), [groups]);

  const patch = (p: Record<string, string | null>) => {
    const next = { ...values };
    for (const [k, v] of Object.entries(p)) {
      if (v === null || v === "") delete next[k];
      else next[k] = v;
    }
    onChange(next);
  };
  function openPanel() {
    const d: Record<string, string> = {};
    for (const g of groups) for (const k of paramsOf(g)) d[k] = values[k] ?? "";
    setDraft(d);
    setOpen(true);
  }
  function apply() {
    setOpen(false);
    patch(Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, v || null])));
  }

  return (
    <>
      <Button icon={<SlidersHorizontal />} onClick={openPanel} aria-haspopup="dialog" data-testid="list-filter-button">
        סינון
        {chips.length > 0 && <span className="num ms-0.5 inline-flex min-w-5 items-center justify-center rounded-full bg-ink px-1.5 text-[11.5px] leading-5 text-paper">{chips.length}</span>}
      </Button>
      {extra}
      {chips.length > 0 && (
        <div className="flex w-full flex-wrap items-center gap-1.5 sm:order-last" data-testid="active-filters" aria-label="סינונים פעילים">
          {chips.map((c) => (
            <span key={c.id} className="inline-flex items-center gap-1 rounded-full bg-stone py-0.5 pe-1 ps-2.5 text-[12.5px] text-ink-2 ring-1 ring-rule">
              {c.label}
              <button type="button" onClick={() => patch(c.clear)} aria-label={`הסרת הסינון: ${c.label}`} className="rounded-full p-0.5 text-muted hover:bg-rule hover:text-ink">
                <X className="size-3" />
              </button>
            </span>
          ))}
          <button type="button" onClick={() => onChange({})} data-testid="list-reset" className="rounded-md px-2 py-0.5 text-[12.5px] font-medium text-accent-2 hover:bg-accent-soft">
            איפוס הסינונים
          </button>
        </div>
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="סינון"
        description="בתוך קבוצה — מספיק שאחד מהערכים מתאים. בין קבוצות — כל התנאים חייבים להתקיים."
        width="lg"
        footer={
          <>
            <Button variant="primary" onClick={apply} data-testid="filter-apply">
              הצגת תוצאות
            </Button>
            <Button variant="ghost" onClick={() => setDraft((d) => Object.fromEntries(Object.keys(d).map((k) => [k, ""])))}>
              ניקוי הבחירות
            </Button>
          </>
        }
      >
        <div className="space-y-6">
          {sections.map((s) => (
            <section key={s.name} aria-label={s.name}>
              <h3 className="mb-2.5 border-b border-rule pb-1.5 text-[13px] font-semibold text-ink">{s.name}</h3>
              <div className="space-y-4">
                {s.groups.map((g) => (
                  <GroupEditor key={g.key} group={g} draft={draft} setDraft={setDraft} />
                ))}
              </div>
            </section>
          ))}
        </div>
      </Dialog>
    </>
  );
}
