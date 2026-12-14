import Link from "next/link";
import { requirePageUser } from "@/server/auth/principal";
import { getAiMonitor } from "@/server/services/ai-monitor";
import { Panel, Stat } from "@/components/ui/misc";
import { fmt } from "@/i18n";
import { cn } from "@/lib/cn";

export const metadata = { title: "ניטור AI" };
export const dynamic = "force-dynamic";

const LANE: Record<string, string> = { interactive: "תיקונים אינטראקטיביים", analysis: "ניתוח ספרים", image: "עיבוד תמונות", cutout: "חיתוך כלי כסף", render: "רינדור", maintenance: "תחזוקה וייצוא", external: "סנכרון לביטספיריט" };
const TYPE: Record<string, string> = { AI_ANALYZE: "ניתוח", AI_REWRITE: "תיקון ממוקד", CATALOG_FINALIZE: "התאמה לאחר אישור", DESIGN_RENDER: "רינדור עיצוב", PROCESS_ASSET: "תצוגה מקדימה", PROCESS_FINAL: "עיבוד תמונה", CUTOUT: "חיתוך כלי כסף", EXPORT_ZIP: "ייצוא", DELETE_ITEMS: "מחיקת ספרים", DELETE_CATALOGS: "מחיקת קטלוגים", PURGE_TRASH: "ניקוי סל" };
const sec = (n: number | null) => (n === null ? "-" : n < 90 ? `${n.toFixed(1)} שנ׳` : `${(n / 60).toFixed(1)} דק׳`);
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/** Queue, provider calls, errors, costs, research and renderer. Admin only; no keys and no request content. */
export default async function AiMonitorPage({ searchParams }: { searchParams: Promise<{ hours?: string }> }) {
  const user = await requirePageUser("ai.monitor");
  const hours = Math.min(720, Math.max(1, Number((await searchParams).hours) || 24));
  const m = await getAiMonitor(user.organizationId, hours);
  const active = m.lanes.reduce((s, l) => s + l.running, 0);
  const queued = m.lanes.reduce((s, l) => s + l.queued, 0);
  return (
    <div className="space-y-6" data-testid="ai-monitor">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-muted">תקופה:</span>
        {[24, 168, 720].map((h) => (
          <Link key={h} href={`/settings/ai-monitor?hours=${h}`} className={cn("rounded-md px-2.5 py-1", hours === h ? "bg-ink text-paper" : "bg-stone text-ink-2")}>
            {h === 24 ? "24 שעות" : h === 168 ? "7 ימים" : "30 ימים"}
          </Link>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="משימות פעילות" value={fmt.num(active)} />
        <Stat label="ממתינות" value={fmt.num(queued)} />
        <Stat label="עלות היום" value={`$${m.spentTodayUsd.toFixed(2)}`} />
        <Stat label="שיעור שגיאות / ניסיונות חוזרים" value={`${pct(m.errorRate)} / ${pct(m.retryRate)}`} />
      </div>

      {m.cooldowns.length > 0 && (
        <p className="rounded-md bg-warn-soft px-4 py-2.5 text-[13px] text-warn">
          {m.cooldowns.map((c) => `${c.key}: ${c.reason ?? "ממתין"} עד ${fmt.dateTime(new Date(c.until))}`).join(" · ")}
        </p>
      )}

      <Table title="תור ומקביליות" head={["משאב", "רצות / מגבלה", "ממתינות", "המתנה ממוצעת", "המתנה מרבית"]} rows={m.lanes.map((l) => [LANE[l.lane] ?? l.lane, `${l.running} / ${l.limit}`, l.queued, sec(l.avgWaitSeconds), sec(l.maxWaitSeconds)])} />
      <Table
        title="קריאות לספק"
        head={["ספק", "מודל", "קריאות", "נכשלו", "טוקנים קלט", "טוקנים פלט", "עלות", "זמן ממוצע"]}
        rows={m.calls.map((c) => [c.provider, c.model, c.calls, c.failed, fmt.num(c.input), fmt.num(c.output), `$${c.cost.toFixed(3)}`, sec(c.ms === null ? null : c.ms / 1000)])}
      />
      <Table title="זמן לפי שלב (קריאות שהצליחו)" head={["שלב", "קריאות", "זמן ממוצע"]} rows={m.stages.map((s) => [s.purpose, s.calls, sec(s.ms === null ? null : s.ms / 1000)])} />
      <Table title="שגיאות לפי ספק, מודל וסוג" head={["ספק", "מודל", "סוג", "מספר"]} rows={m.errors.map((e) => [e.provider, e.model, e.kind, e.n])} />
      <Table title="משימות שנכשלו" head={["סוג", "מועד", "ניסיונות", "שגיאה"]} rows={m.failed.map((f) => [TYPE[f.type] ?? f.type, f.at ? fmt.dateTime(new Date(f.at)) : "-", f.attempts, f.error ?? "-"])} />

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="מחקר והרכבה">
          <p className="px-5 py-4 text-[13px]">
            הרצות עם הרכבה מלאה: <span className="num font-semibold">{m.composedRuns}</span> · חלקיות: <span className="num font-semibold">{m.partialRuns}</span>
          </p>
        </Panel>
        <Panel title="מנוע הרינדור">
          <div className="space-y-1 px-5 py-4 text-[13px]">
            <p>
              {m.renderer.available === false ? <span className="text-danger">לא זמין בשרת זה</span> : m.renderer.available ? "פעיל" : "טרם הופעל מאז עליית השרת"} · רינדורים: <span className="num">{m.renderer.renders}</span> · כשלים: <span className="num">{m.renderer.failures}</span>
              {m.renderer.lastMs !== null && <> · אחרון: <span className="num">{m.renderer.lastMs}</span> מ״ש</>}
            </p>
            {m.renderer.lastError && <p className="text-[12px] text-muted" dir="ltr">{m.renderer.lastError.split("\n")[0]}</p>}
            <p className="text-muted">עיצובים: {m.designs.map((d) => `${d.status} ${d.n}`).join(" · ") || "אין"}</p>
          </div>
        </Panel>
      </div>
    </div>
  );
}

function Table({ title, head, rows }: { title: string; head: string[]; rows: (string | number)[][] }) {
  return (
    <Panel title={title}>
      {rows.length === 0 ? (
        <p className="px-5 py-4 text-[13px] text-muted">אין נתונים בתקופה.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-rule text-[12px] text-muted">
                {head.map((h) => (
                  <th key={h} className="px-4 py-2 text-start font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j} className="num px-4 py-2">
                      {c}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
