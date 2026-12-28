import Link from "next/link";
import { cn } from "@/lib/cn";

export interface QuickOption {
  label: string;
  /** the value of the filter in the address; null = the filter is off */
  value: string | null;
  count?: number;
}

/**
 * One-click filter above a list: links that set one filter in the address and keep the others (search, catalog, ...).
 * Server-rendered, so the list below is re-read by the page as with any other filter.
 */
export function QuickFilter({ path, sp, name, options, label, className }: { path: string; sp: Record<string, string | undefined>; name: string; options: QuickOption[]; label?: string; className?: string }) {
  const current = sp[name] ?? null;
  const href = (value: string | null) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) if (k !== name && v) q.set(k, v);
    if (value) q.set(name, value);
    const s = q.toString();
    return s ? `${path}?${s}` : path;
  };
  return (
    <div className={cn("mb-3 flex flex-wrap items-center gap-2", className)} data-testid={`quick-${name}`}>
      {label && <span className="text-[12.5px] text-muted">{label}</span>}
      {options.map((o) => {
        const active = (o.value ?? null) === current;
        return (
          <Link
            key={o.label}
            href={href(o.value)}
            aria-current={active ? "true" : undefined}
            className={cn("rounded-full border px-3.5 py-1.5 text-[13px] transition-colors", active ? "border-ink bg-ink text-paper" : "border-rule bg-paper text-ink-2 hover:bg-stone-2")}
          >
            {o.label}
            {o.count !== undefined && <span className="num ms-1.5 opacity-70">{o.count}</span>}
          </Link>
        );
      })}
    </div>
  );
}
