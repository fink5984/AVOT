"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Select } from "@/components/ui/field";

/** A catalog drop-down for a list: sets ?catalogId= (and keeps the other filters); empty = all catalogs. */
export function CatalogSelect({ catalogs, name = "catalogId", allLabel = "כל הקטלוגים" }: { catalogs: { id: string; label: string }[]; name?: string; allLabel?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const current = sp.get(name) ?? "";
  function change(value: string) {
    const q = new URLSearchParams(sp.toString());
    if (value) q.set(name, value);
    else q.delete(name);
    const s = q.toString();
    router.push(s ? `${pathname}?${s}` : pathname);
  }
  return (
    <Select aria-label="קטלוג" value={current} onChange={(e) => change(e.target.value)} className="min-w-52 max-w-full" data-testid="catalog-select">
      <option value="">{allLabel}</option>
      {catalogs.map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
        </option>
      ))}
    </Select>
  );
}
