"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Camera, ChevronLeft, ClipboardList, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/misc";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmt } from "@/i18n";
import { AREA_LABEL, waitingText } from "@/lib/task-labels";
import type { TaskArea, TaskGroupSummary, TaskRow } from "@/server/services/tasks";

interface Data {
  at: string;
  groups: TaskGroupSummary[];
  list: { group: { key: string; label: string; hint: string; area: TaskArea; longHours: number }; total: number; shown: number; capped: boolean; page: number; pages: number; rows: TaskRow[] } | null;
}
interface Query {
  group: string;
  consignorId: string;
  houseId: string;
  catalogId: string;
  sort: "waiting" | "updated";
  page: number;
}
interface Filters {
  houses: { id: string; name: string }[];
  consignors: { id: string; name: string }[];
  catalogs: { id: string; number: string; name: string; auctionHouseId: string }[];
}

const POLL_MS = 60_000;
const AREAS: TaskArea[] = ["photo", "ai", "edit", "consignor", "warehouse"];

export function TasksClient({ initial, filters, initialQuery }: { initial: Data; filters: Filters; initialQuery: Query }) {
  const [data, setData] = useState<Data>(initial);
  const [q, setQ] = useState<Query>(initialQuery);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const qRef = useRef(q);
  qRef.current = q;

  const url = useCallback((x: Query) => {
    const p = new URLSearchParams();
    if (x.group) p.set("group", x.group);
    if (x.consignorId) p.set("consignorId", x.consignorId);
    if (x.houseId) p.set("houseId", x.houseId);
    if (x.catalogId) p.set("catalogId", x.catalogId);
    if (x.sort !== "waiting") p.set("sort", x.sort);
    if (x.page > 1) p.set("page", String(x.page));
    return p.toString();
  }, []);

  /** the one refresh: the counts and the open list together */
  const load = useCallback(
    async (x: Query, quiet = false) => {
      const n = ++seq.current;
      if (!quiet) setLoading(true);
      try {
        const r = await api<Data>(`/api/tasks?${url(x)}`);
        if (n === seq.current) {
          setData(r);
          setError(null);
        }
      } catch (e) {
        if (n === seq.current) setError(errorMessage(e));
      } finally {
        if (n === seq.current) setLoading(false);
      }
    },
    [url],
  );

  function change(patch: Partial<Query>) {
    const next = { ...q, page: 1, ...patch };
    setQ(next);
    window.history.replaceState(null, "", `/tasks${url(next) ? `?${url(next)}` : ""}`);
    void load(next);
  }

  // live: the same request on a timer while the tab is visible, and once when the tab comes back
  useEffect(() => {
    const tick = () => document.visibilityState === "visible" && void load(qRef.current, true);
    const t = setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [load]);

  const byArea = useMemo(() => AREAS.map((a) => ({ area: a, groups: data.groups.filter((g) => g.area === a) })).filter((a) => a.groups.length), [data.groups]);
  const catalogs = filters.catalogs.filter((c) => !q.houseId || c.auctionHouseId === q.houseId);
  const sel = (label: string, value: string, onChange: (v: string) => void, options: { value: string; label: string }[], testId: string) => (
    <label className="flex min-w-0 flex-col gap-1 text-[12px] text-muted">
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId} className="h-9 max-w-[16rem] rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink">
        <option value="">הכול</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );

  if (!data.groups.length)
    return (
      <EmptyState icon={<ClipboardList />} title="אין משימות להצגה">
        בהרשאות שלך אין קבוצות משימות. למידע נוסף פנו למנהל המערכת.
      </EmptyState>
    );

  const list = data.list;
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]" data-testid="tasks">
      {/* the groups: a compact list, not cards */}
      <nav aria-label="קבוצות משימות" className="card divide-y divide-rule overflow-hidden">
        {byArea.map(({ area, groups }) => (
          <div key={area}>
            <div className="bg-stone-2 px-4 py-1.5 text-[11.5px] font-semibold text-muted">{AREA_LABEL[area]}</div>
            <ul>
              {groups.map((g) => (
                <li key={g.key}>
                  <button
                    type="button"
                    onClick={() => change({ group: g.key })}
                    aria-current={q.group === g.key ? "true" : undefined}
                    title={g.hint}
                    data-testid={`task-group-${g.key}`}
                    data-count={g.count}
                    className={cn("flex w-full items-center gap-2 px-4 py-2.5 text-start text-[13.5px] transition-colors hover:bg-stone-2", q.group === g.key && "bg-stone font-medium")}
                  >
                    <span className="min-w-0 flex-1 truncate">{g.label}</span>
                    {g.long > 0 && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-warn-soft px-1.5 py-0.5 text-[11px] font-medium text-warn" title={`${g.long} ממתינים זמן ממושך`}>
                        <AlertTriangle className="size-3" aria-hidden />
                        <span className="num">{g.long}</span>
                      </span>
                    )}
                    <span className={cn("num min-w-8 rounded-full px-2 py-0.5 text-center text-[12.5px] font-semibold", g.count ? "bg-ink text-paper" : "bg-stone text-faint")}>{fmt.num(g.count)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <p className="px-4 py-2.5 text-[11.5px] leading-relaxed text-faint">סימן האזהרה מציין ספרים שממתינים זמן ממושך. ספר יכול להופיע ביותר מקבוצה, ולכן אין סכום כולל.</p>
      </nav>

      <section className="min-w-0 space-y-3" aria-live="polite">
        <div className="card flex flex-wrap items-end gap-3 px-4 py-3">
          {filters.consignors.length > 0 && sel("מפקיד", q.consignorId, (v) => change({ consignorId: v }), filters.consignors.map((c) => ({ value: c.id, label: c.name })), "task-filter-consignor")}
          {filters.houses.length > 0 && sel("בית מכירות", q.houseId, (v) => change({ houseId: v, catalogId: "" }), filters.houses.map((h) => ({ value: h.id, label: h.name })), "task-filter-house")}
          {catalogs.length > 0 && sel("קטלוג", q.catalogId, (v) => change({ catalogId: v }), catalogs.map((c) => ({ value: c.id, label: `${c.number} · ${c.name}` })), "task-filter-catalog")}
          <label className="flex flex-col gap-1 text-[12px] text-muted">
            מיון
            <select value={q.sort} onChange={(e) => change({ sort: e.target.value as Query["sort"] })} data-testid="task-sort" className="h-9 rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink">
              <option value="waiting">זמן המתנה (הארוך ראשון)</option>
              <option value="updated">עדכון אחרון</option>
            </select>
          </label>
          <span className="ms-auto flex items-center gap-2 text-[12px] text-muted">
            עודכן <span className="num">{fmt.dateTime(new Date(data.at))}</span>
            <Button size="sm" variant="ghost" icon={<RefreshCw className={cn(loading && "animate-spin")} />} onClick={() => void load(q)} aria-label="רענון">
              רענון
            </Button>
          </span>
        </div>
        {error && (
          <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" role="alert">
            {error}
          </p>
        )}

        {!list ? (
          <div className="card px-6 py-14 text-center text-[14px] text-muted">בחרו קבוצת משימות מהרשימה כדי לראות את הספרים.</div>
        ) : (
          <div className="card overflow-hidden" data-testid="task-list" data-group={list.group.key}>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-rule px-4 py-3">
              <h2 className="text-[16px] font-semibold">{list.group.label}</h2>
              <span className="num text-[13px] font-semibold" data-testid="task-total">
                {fmt.num(list.total)}
              </span>
              <span className="text-[12.5px] text-muted">{list.group.hint}</span>
              {list.capped && (
                <span className="text-[12px] text-warn">
                  מוצגים {fmt.num(list.shown)} הראשונים מתוך {fmt.num(list.total)}: צמצמו בסינון.
                </span>
              )}
            </div>
            {list.rows.length === 0 ? (
              <p className="px-4 py-10 text-center text-[13.5px] text-muted">אין ספרים בקבוצה הזו{q.consignorId || q.houseId || q.catalogId ? " לפי הסינון שנבחר" : ""}.</p>
            ) : (
              <ul className="divide-y divide-rule">
                {list.rows.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-[13.5px] hover:bg-stone-2/60" data-testid="task-row">
                    <Link href={r.href} className="min-w-0 flex-1 basis-60">
                      <span className="block truncate font-medium text-ink hover:underline">{r.title}</span>
                      <span className="block truncate text-[12px] text-muted">
                        <span className="num font-mono">{r.inventoryNumber}</span>
                        {r.consignor && <> · {r.consignor.name}</>}
                        {r.catalog && (
                          <>
                            {" "}
                            · {r.catalog.house} · קטלוג <span className="num">{r.catalog.number}</span> · פריט <span className="num">{r.catalog.lotNumber}</span>
                          </>
                        )}
                      </span>
                    </Link>
                    <span
                      className={cn("inline-flex min-w-20 items-center justify-end gap-1 text-[12.5px]", r.long ? "font-semibold text-warn" : "text-ink-2")}
                      title={r.since ? `מאז ${fmt.dateTime(new Date(r.since))}` : "תחילת ההמתנה אינה ידועה"}
                      data-long={r.long ? "1" : undefined}
                    >
                      {r.long && <AlertTriangle className="size-3.5" aria-label="ממתין זמן ממושך" />}
                      <span className="num">{waitingText(r.waitingHours)}</span>
                    </span>
                    <span className="hidden w-36 text-end text-[12px] text-muted md:block" title="עדכון אחרון">
                      <span className="num">{fmt.dateTime(new Date(r.updatedAt))}</span>
                    </span>
                    {r.action && (
                      <Link href={r.action.href} className="inline-flex h-8 items-center gap-1 rounded-md border border-rule-strong bg-paper px-2.5 text-[12.5px] hover:bg-stone-2">
                        <Camera className="size-3.5" /> {r.action.label}
                      </Link>
                    )}
                    <Link href={r.href} aria-label="פתיחה" className="text-faint hover:text-ink">
                      <ChevronLeft className="size-4" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {list.pages > 1 && (
              <div className="flex items-center justify-center gap-3 border-t border-rule px-4 py-2.5 text-[13px]">
                <Button size="sm" disabled={list.page <= 1} onClick={() => change({ page: list.page - 1 })}>
                  הקודם
                </Button>
                <span className="text-muted">
                  עמוד <span className="num">{list.page}</span> מתוך <span className="num">{list.pages}</span>
                </span>
                <Button size="sm" disabled={list.page >= list.pages} onClick={() => change({ page: list.page + 1 })}>
                  הבא
                </Button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
