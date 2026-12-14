import { requirePageUser } from "@/server/auth/principal";
import { cutoutReport } from "@/server/services/cutout-report";
import { engineName } from "@/server/cutout/engine";
import { rates } from "@/server/cutout/cost";
import { Panel, Stat } from "@/components/ui/misc";
import { fmt } from "@/i18n";

export const metadata = { title: "עלות חיתוך" };
export const dynamic = "force-dynamic";

const ENGINE = { local: "בתוך שרת האתר", remote: "בשירות נפרד", off: "כבוי" } as const;
const usd = (n: number) => `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`;

/** What the automatic cutting of object photos cost, from the measurement of every run. */
export default async function CutoutCostPage() {
  const user = await requirePageUser("ai.monitor");
  const { months, total } = await cutoutReport(user.organizationId);
  const r = rates();
  return (
    <div className="space-y-6" data-testid="cutout-cost">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="תמונות שנחתכו" value={fmt.num(total.photos)} />
        <Stat label="עלות משוערת, סך הכול" value={usd(total.costUsd)} />
        <Stat label="ממוצע לתמונה" value={total.photos ? usd(total.costUsd / total.photos) : "-"} />
        <Stat label="המנוע רץ" value={ENGINE[engineName()]} />
      </div>
      <Panel title="לפי חודש">
        {months.length === 0 ? (
          <p className="px-5 py-4 text-[13px] text-muted">עוד לא נחתכה אף תמונה.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-rule text-start text-muted">
                  {["חודש", "תמונות", "הרצות", "נכשלו", "זמן ממוצע (שנ׳)", "זיכרון בשיא (GB)", "עלות"].map((h) => (
                    <th key={h} className="px-4 py-2 text-start font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {months.map((m) => (
                  <tr key={m.label}>
                    <td className="px-4 py-2 font-medium">{m.label}</td>
                    <td className="num px-4 py-2">{fmt.num(m.photos)}</td>
                    <td className="num px-4 py-2">{fmt.num(m.runs)}</td>
                    <td className="num px-4 py-2">{fmt.num(m.failed)}</td>
                    <td className="num px-4 py-2">{m.avgSeconds?.toFixed(0) ?? "-"}</td>
                    <td className="num px-4 py-2">{m.peakGb?.toFixed(1) ?? "-"}</td>
                    <td className="num px-4 py-2">{usd(m.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="text-[12.5px] text-muted">
        העלות מחושבת מזמן הריצה, זמן המעבד והזיכרון שנמדדו בכל חיתוך, לפי <span className="num">${r.ramPerGbMinute}</span> לג׳יגה־בייט לדקה ו־<span className="num">${r.cpuPerVcpuMinute}</span> לליבה לדקה. זו הערכה: החשבון של ספק השרת הוא הקובע, ובשירות נפרד יש גם עלות קטנה של השירות עצמו כשהוא ממתין.
      </p>
    </div>
  );
}
