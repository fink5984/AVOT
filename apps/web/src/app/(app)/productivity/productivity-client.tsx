"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Download, Info, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmt } from "@/i18n";
import { METRICS, PRESET_LABEL, ROLE_LABEL, metricDef, type MetricId, type Preset } from "@/lib/productivity-metrics";
import type { Cell, ProductivityFilter, ProductivityReport } from "@/server/services/productivity";

type Detail = { rows: { at: string; user: string; itemId: string | null; inventoryNumber: string | null; title: string | null; note: string | null }[]; total: number };

const pct = (now: number, before: number) => (before === 0 ? (now === 0 ? null : "חדש") : `${now >= before ? "+" : "−"}${Math.abs(Math.round(((now - before) / before) * 100))}%`);

function qs(f: ProductivityFilter) {
  const p = new URLSearchParams();
  p.set("preset", f.preset);
  if (f.preset === "custom" && f.from && f.to) {
    p.set("from", f.from);
    p.set("to", f.to);
  }
  if (f.role) p.set("role", f.role);
  if (f.userId) p.set("userId", f.userId);
  if (f.metric) p.set("metric", f.metric);
  if (f.compare) p.set("compare", "true");
  return p.toString();
}

/** the headline figure of a cell: books (photos for the photos metric) */
const headline = (c: Cell | undefined) => c?.books ?? 0;

function Delta({ now, before }: { now: number; before: number | undefined }) {
  if (before === undefined) return null;
  const t = pct(now, before);
  if (t === null) return <span className="text-faint">·</span>;
  return (
    <span className={cn("text-[11px] font-medium", now > before ? "text-green-2" : now < before ? "text-danger" : "text-muted")} title={`בתקופה הקודמת: ${before}`}>
      {t}
    </span>
  );
}

/** operations per day: plain bars (and the previous period as a thin line behind) */
function Chart({ data, unit }: { data: ProductivityReport["chart"]; unit: "hour" | "day" }) {
  const max = Math.max(1, ...data.map((d) => Math.max(d.ops, d.previousOps ?? 0)));
  const W = 720;
  const H = 150;
  const bw = W / Math.max(1, data.length);
  const label = (d: string) => (unit === "hour" ? `${d}:00` : `${d.slice(8, 10)}.${d.slice(5, 7)}`);
  const every = unit === "hour" ? 3 : Math.ceil(data.length / 12);
  return (
    <svg viewBox={`0 0 ${W} ${H + 22}`} className="h-44 w-full" role="img" aria-label="גרף תפוקה לפי יום" data-testid="productivity-chart" preserveAspectRatio="none">
      {data.map((d, i) => {
        const h = (d.ops / max) * H;
        const x = W - (i + 1) * bw; // RTL: the first day is on the right
        return (
          <g key={d.date}>
            {d.previousOps !== null && <rect x={x + bw * 0.1} y={H - (d.previousOps / max) * H} width={bw * 0.8} height={Math.max(1, (d.previousOps / max) * H)} fill="none" stroke="var(--color-rule-strong)" strokeDasharray="3 2" />}
            <rect x={x + bw * 0.18} y={H - h} width={bw * 0.64} height={Math.max(d.ops ? 2 : 0, h)} rx={2} fill="var(--color-ink)" opacity={0.85}>
              <title>{`${unit === "hour" ? `${d.date}:00` : d.date}: ${d.ops} פעולות${d.previousOps !== null ? ` · בתקופה הקודמת ${d.previousOps}` : ""}`}</title>
            </rect>
            {i % every === 0 && (
              <text x={x + bw / 2} y={H + 15} textAnchor="middle" fontSize="10" fill="var(--color-muted)">
                {label(d.date)}
              </text>
            )}
          </g>
        );
      })}
      <line x1="0" x2={W} y1={H} y2={H} stroke="var(--color-rule)" />
    </svg>
  );
}

export function ProductivityClient({ initial }: { initial: ProductivityReport }) {
  const [rep, setRep] = useState(initial);
  const [f, setF] = useState<ProductivityFilter>(initial.filter);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ title: string; data: Detail | null } | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (next: ProductivityFilter) => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const r = await api<ProductivityReport>(`/api/productivity?${qs(next)}`);
      if (n === seq.current) {
        setRep(r);
        setError(null);
      }
    } catch (e) {
      if (n === seq.current) setError(errorMessage(e));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, []);

  function change(patch: Partial<ProductivityFilter>) {
    const next = { ...f, ...patch };
    setF(next);
    window.history.replaceState(null, "", `/productivity?${qs(next)}`);
    // a custom range is applied when both dates are there
    if (next.preset === "custom" && !(next.from && next.to)) return;
    void load(next);
  }

  async function open(metric: MetricId, who: string | null, who_name: string) {
    const m = metricDef(metric)!;
    setDetail({ title: `${m.label}${who_name ? ` · ${who_name}` : ""}`, data: null });
    try {
      setDetail({ title: `${m.label}${who_name ? ` · ${who_name}` : ""}`, data: await api<Detail>(`/api/productivity/details?${qs(f)}&metric=${metric}${who ? `&who=${who}` : ""}`) });
    } catch (e) {
      setError(errorMessage(e));
      setDetail(null);
    }
  }

  const sameDay = rep.range.fromDate === rep.range.toDate;
  const metrics = METRICS.filter((m) => !f.metric || m.id === f.metric);
  const compare = !!rep.previousTotals;
  const unavailable = new Set(rep.unavailable);
  // employees who did nothing in the period are one quiet line, not a row of zeros each
  const active = rep.users.filter((u) => u.totalOps > 0);
  const idle = rep.users.filter((u) => u.totalOps === 0);
  const chip = (cls: string, text: React.ReactNode) => <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", cls)}>{text}</span>;

  return (
    <div className="space-y-4" data-testid="productivity">
      <div className="card flex flex-wrap items-end gap-3 px-4 py-3 text-[13px]">
        <div className="inline-flex rounded-md border border-rule p-0.5" role="tablist" aria-label="תקופה">
          {(["today", "week", "month", "custom"] as Preset[]).map((p) => (
            <button key={p} type="button" role="tab" aria-selected={f.preset === p} data-testid={`preset-${p}`} className={cn("rounded px-3 py-1.5", f.preset === p ? "bg-ink text-paper" : "text-ink-2 hover:bg-stone")} onClick={() => change({ preset: p })}>
              {PRESET_LABEL[p]}
            </button>
          ))}
        </div>
        {f.preset === "custom" && (
          <>
            <label className="flex flex-col gap-1 text-[12px] text-muted">
              מתאריך
              <input type="date" value={f.from ?? ""} onChange={(e) => change({ from: e.target.value })} className="h-9 rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink" data-testid="range-from" />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-muted">
              עד תאריך
              <input type="date" value={f.to ?? ""} onChange={(e) => change({ to: e.target.value })} className="h-9 rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink" data-testid="range-to" />
            </label>
          </>
        )}
        <label className="flex flex-col gap-1 text-[12px] text-muted">
          תפקיד
          <select value={f.role ?? ""} onChange={(e) => change({ role: (e.target.value || undefined) as ProductivityFilter["role"], userId: undefined })} className="h-9 rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink" data-testid="filter-role">
            <option value="">כל התפקידים</option>
            {(["ADMIN", "EDITOR", "PHOTOGRAPHER", "WAREHOUSE", "VIEWER"] as const).map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-muted">
          עובד
          <select value={f.userId ?? ""} onChange={(e) => change({ userId: e.target.value || undefined })} className="h-9 max-w-[14rem] rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink" data-testid="filter-user">
            <option value="">כל העובדים</option>
            {rep.filters.users.filter((u) => !f.role || u.role === f.role).map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-muted">
          סוג פעילות
          <select value={f.metric ?? ""} onChange={(e) => change({ metric: e.target.value || undefined })} className="h-9 max-w-[14rem] rounded-md border border-rule-strong bg-paper px-2 text-[13px] text-ink" data-testid="filter-metric">
            <option value="">כל הפעילויות</option>
            {METRICS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex h-9 cursor-pointer items-center gap-2 text-[13px] text-ink">
          <input type="checkbox" className="size-4 accent-[var(--color-ink)]" checked={!!f.compare} onChange={(e) => change({ compare: e.target.checked || undefined })} data-testid="filter-compare" />
          השוואה לתקופה הקודמת
        </label>
        <span className="ms-auto flex items-center gap-2">
          <Button size="sm" variant="ghost" icon={<RefreshCw className={cn(loading && "animate-spin")} />} onClick={() => void load(f)} aria-label="רענון">
            רענון
          </Button>
          <a className="inline-flex h-8 items-center gap-1.5 rounded-md border border-rule-strong bg-paper px-3 text-[13px] font-medium hover:bg-stone-2" href={`/api/productivity/export?${qs(f)}`} data-testid="export-xlsx">
            <Download className="size-3.5" /> ייצוא לאקסל
          </a>
        </span>
      </div>

      <p className="text-[12.5px] text-muted" data-testid="range-label">
        {sameDay ? `יום ${rep.range.fromDate}` : `${rep.range.fromDate} עד ${rep.range.toDate}`} · שעון ישראל
        {rep.previous && <> · בהשוואה ל-{rep.previous.fromDate === rep.previous.toDate ? rep.previous.fromDate : `${rep.previous.fromDate} עד ${rep.previous.toDate}`}</>}
      </p>
      {error && (
        <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" role="alert">
          {error}
        </p>
      )}
      {rep.truncated && (
        <p className="flex gap-2 rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn" role="status">
          <Info className="mt-0.5 size-4 shrink-0" /> התקופה גדולה מאוד וחלק מהפעולות לא נכלל. צמצמו את הטווח לתוצאה מלאה.
        </p>
      )}

      {/* the summary: all employees together */}
      <section className="card divide-y divide-rule overflow-hidden" aria-label="סיכום הפעילות">
        <div className="flex flex-wrap items-baseline gap-x-3 border-b border-rule px-4 py-2.5">
          <h2 className="text-[15px] font-semibold">סיכום הפעילות</h2>
          <span className="text-[12px] text-muted">ספרים ייחודיים ופעולות, כל העובדים יחד</span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
          {metrics.map((m) => {
            const c = rep.totals[m.id];
            const na = unavailable.has(m.id);
            return (
              <button
                key={m.id}
                type="button"
                disabled={na}
                onClick={() => void open(m.id, null, "")}
                title={m.hint}
                data-testid={`total-${m.id}`}
                className="flex flex-col items-start gap-0.5 border-b border-s border-rule bg-paper px-4 py-3 text-start hover:bg-stone-2 disabled:cursor-default disabled:hover:bg-paper"
              >
                <span className="text-[12px] text-muted">{m.label}</span>
                {na ? (
                  <span className="text-[13px] text-faint" data-testid={`na-${m.id}`}>
                    לא זמין
                  </span>
                ) : (
                  <span className="flex items-baseline gap-2">
                    <span className="num text-[22px] font-semibold leading-none">{fmt.num(headline(c))}</span>
                    {compare && <Delta now={headline(c)} before={headline(rep.previousTotals?.[m.id])} />}
                  </span>
                )}
                {!na && (
                  <span className="text-[11.5px] text-muted">
                    <span className="num">{fmt.num(c?.ops ?? 0)}</span> {m.opLabel}
                    {c && c.repeat > 0 && <> · {c.repeat} חוזרים</>}
                    {c && c.cancelled > 0 && <> · {c.cancelled} בוטלו</>}
                  </span>
                )}
                {rep.partial[m.id] && <span className="text-[11px] text-warn">זמין מ-{rep.partial[m.id]}</span>}
              </button>
            );
          })}
        </div>
      </section>

      <section className="card px-4 py-3" aria-label="גרף תפוקה">
        <div className="mb-1 flex items-baseline gap-3">
          <h2 className="text-[15px] font-semibold">תפוקה לאורך התקופה</h2>
          <span className="text-[12px] text-muted">פעולות {rep.chartUnit === "hour" ? "לפי שעה (שעון ישראל)" : "ליום"}{compare ? " (הקו המקווקו: התקופה הקודמת)" : ""}</span>
        </div>
        {rep.chart.every((d) => d.ops === 0 && !d.previousOps) ? <p className="py-6 text-center text-[13px] text-muted">אין פעילות בתקופה שנבחרה.</p> : <Chart data={rep.chart} unit={rep.chartUnit} />}
      </section>

      {/* by employee */}
      <section className="card overflow-hidden" aria-label="טבלה לפי עובדים">
        <div className="border-b border-rule px-4 py-2.5">
          <h2 className="text-[15px] font-semibold">לפי עובדים</h2>
        </div>
        {rep.users.length === 0 || active.length === 0 && idle.length === 0 ? (
          <p className="px-4 py-8 text-center text-[13px] text-muted">אין עובדים או פעילות לפי הסינון שנבחר.</p>
        ) : (
          <>
          <ul className="divide-y divide-rule">
            {active.map((u) => (
              <li key={u.id} className="px-4 py-3" data-testid="productivity-user" data-user={u.name}>
                <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-[14.5px] font-semibold">{u.name}</span>
                  {chip("bg-stone text-ink-2", ROLE_LABEL[u.role] ?? u.role)}
                  <span className="text-[12px] text-muted">
                    <span className="num">{fmt.num(u.totalOps)}</span> פעולות בסך הכול
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {u.shown.length === 0 && <span className="text-[12.5px] text-faint">אין מדדים לתפקיד זה</span>}
                  {u.shown.map((id) => {
                    const m = metricDef(id)!;
                    const c = u.cells[id];
                    const na = unavailable.has(id);
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={na || !c}
                        onClick={() => void open(id, u.id, u.name)}
                        title={m.hint}
                        data-testid={`cell-${id}`}
                        data-books={c?.books ?? 0}
                        data-ops={c?.ops ?? 0}
                        className={cn("flex min-w-32 flex-col items-start rounded-md border border-rule px-3 py-2 text-start", c ? "hover:bg-stone-2" : "opacity-60")}
                      >
                        <span className="text-[11.5px] text-muted">{m.label}</span>
                        {na ? (
                          <span className="text-[12.5px] text-faint">לא זמין</span>
                        ) : (
                          <>
                            <span className="flex items-baseline gap-2">
                              <span className="num text-[17px] font-semibold leading-tight">{fmt.num(headline(c))}</span>
                              {compare && <Delta now={headline(c)} before={headline(rep.previousUsers?.[u.id]?.[id])} />}
                            </span>
                            <span className="text-[11px] text-muted">
                              <span className="num">{fmt.num(c?.ops ?? 0)}</span> {m.opLabel}
                              {c && c.repeat > 0 && <> · {c.repeat} חוזרים</>}
                              {c && c.cancelled > 0 && <> · {c.cancelled} בוטלו</>}
                            </span>
                          </>
                        )}
                      </button>
                    );
                  })}
                </div>
              </li>
            ))}
          </ul>
          {idle.length > 0 && (
            <details className="border-t border-rule px-4 py-2.5 text-[13px]" data-testid="idle-users">
              <summary className="cursor-pointer text-muted">{idle.length} עובדים ללא פעילות בתקופה</summary>
              <p className="mt-1.5 text-ink-2">{idle.map((u) => u.name).join(" · ")}</p>
            </details>
          )}
          </>
        )}
      </section>

      {/* kept apart from the employees */}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="card px-4 py-3" aria-label="ניתוחי AI" data-testid="system-ai">
          <h2 className="mb-1 text-[15px] font-semibold">ניתוחי AI (המערכת, לא עובדים)</h2>
          <p className="mb-2 text-[12px] text-muted">פעולות AI אוטומטיות אינן נספרות כעריכה אנושית ואינן מיוחסות לעובד.</p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[13px] sm:grid-cols-4">
            {[
              ["הופעלו", rep.system.aiRequested],
              ["מתוכם אוטומטיים", rep.system.aiAuto],
              ["הסתיימו", rep.system.aiCompleted],
              ["נכשלו", rep.system.aiFailed],
            ].map(([k, v]) => (
              <div key={String(k)}>
                <dt className="text-[11.5px] text-muted">{k}</dt>
                <dd className="num text-[16px] font-semibold">{fmt.num(Number(v))}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section className="card px-4 py-3" aria-label="פעולות מפקידים" data-testid="system-consignors">
          <h2 className="mb-1 text-[15px] font-semibold">מפקידים (פורטל)</h2>
          <p className="mb-2 text-[12px] text-muted">פעולות של מפקידים בפורטל, בנפרד מפעולות העובדים.</p>
          {rep.consignors.length === 0 ? (
            <p className="text-[13px] text-muted">אין פעילות מפקידים בתקופה.</p>
          ) : (
            <ul className="divide-y divide-rule text-[13px]">
              {rep.consignors.map((c) => (
                <li key={c.id} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
                  <span className="font-medium">{c.name}</span>
                  <span className="text-muted">
                    <span className="num">{c.submitted}</span> תיקונים נשלחו · <span className="num">{c.approvedFinal}</span> אישורים סופיים{c.cancelled ? <> · {c.cancelled} בוטלו</> : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {(rep.unavailable.length > 0 || Object.keys(rep.partial).length > 0) && (
        <section className="rounded-md bg-stone-2 px-4 py-3 text-[12.5px] text-ink-2" data-testid="coverage-note">
          <div className="mb-1 flex items-center gap-1.5 font-medium">
            <Info className="size-4" /> זמינות הנתונים
          </div>
          <ul className="list-disc space-y-0.5 ps-5">
            {rep.unavailable.map((id) => (
              <li key={id}>„{metricDef(id)?.label}״: אין נתונים מתועדים במערכת. לא מוצג אפס, כי הנתון אינו ידוע.</li>
            ))}
            {Object.entries(rep.partial).map(([id, since]) => (
              <li key={id}>
                „{metricDef(id)?.label}״: מתועד מ-{since} בלבד. בתקופה שלפני כן הנתון אינו ידוע, וייתכן שחסרות בו פעולות.
              </li>
            ))}
          </ul>
        </section>
      )}

      <Dialog open={!!detail} onClose={() => setDetail(null)} title={detail?.title ?? ""} description={detail?.data ? `${detail.data.total} פעולות${detail.data.rows.length < detail.data.total ? ` (מוצגות ${detail.data.rows.length} האחרונות)` : ""}` : "טוען…"} width="xl">
        {detail?.data && (
          <ul className="divide-y divide-rule text-[13px]" data-testid="detail-rows">
            {detail.data.rows.length === 0 && <li className="py-6 text-center text-muted">אין פעולות.</li>}
            {detail.data.rows.map((r, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2">
                <span className="num w-36 shrink-0 text-[12px] text-muted">{fmt.dateTime(new Date(r.at))}</span>
                <span className="w-28 shrink-0 text-ink-2">{r.user}</span>
                {r.itemId ? (
                  <Link href={`/inventory/${r.itemId}`} className="min-w-0 flex-1 truncate hover:underline">
                    <span className="num font-mono text-[12px]">{r.inventoryNumber}</span> {r.title}
                  </Link>
                ) : (
                  <span className="flex-1 text-faint">—</span>
                )}
                {r.note && <span className="text-[12px] text-muted">{r.note}</span>}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex justify-start">
          <Button icon={<X />} onClick={() => setDetail(null)}>
            סגירה
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
