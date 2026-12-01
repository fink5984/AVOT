import "server-only";
import ExcelJS from "exceljs";
import { db } from "../db";
import type { UserPrincipal } from "../auth/principal";
import { METRICS, ROLE_LABEL } from "@/lib/productivity-metrics";
import { assertAdmin, loadEvents, productivityReport, resolveRange, type ProductivityFilter } from "./productivity";

/**
 * "ייצוא לאקסל" of the throughput screen: the same figures as the screen (for the same filters), and a sheet with every
 * counted operation. Figures that are not available stay empty in the file (never a zero).
 */
export async function buildProductivityWorkbook(user: UserPrincipal, f: ProductivityFilter) {
  assertAdmin(user);
  const rep = await productivityReport(user, f);
  const wb = new ExcelJS.Workbook();
  wb.creator = "AVOT";
  const ws = wb.addWorksheet("סיכום לפי עובדים", { views: [{ rightToLeft: true, state: "frozen", ySplit: 3 }] });
  ws.addRow([`תפוקת עובדים · ${rep.range.fromDate}${rep.range.fromDate === rep.range.toDate ? "" : ` עד ${rep.range.toDate}`} (שעון ישראל)`]).font = { bold: true, size: 13 };
  ws.addRow([rep.previous ? `לשם השוואה: ${rep.previous.fromDate} עד ${rep.previous.toDate}` : ""]);
  const shownMetrics = METRICS.filter((m) => !f.metric || m.id === f.metric);
  const head = ["עובד", "תפקיד", ...shownMetrics.flatMap((m) => [`${m.label} (ספרים)`, `${m.label} (${m.opLabel})`])];
  const hr = ws.addRow(head);
  hr.font = { bold: true };
  for (const u of rep.users) {
    ws.addRow([u.name, ROLE_LABEL[u.role] ?? u.role, ...shownMetrics.flatMap((m): (string | number)[] => (rep.unavailable.includes(m.id) ? ["לא זמין", "לא זמין"] : [u.cells[m.id]?.books ?? 0, u.cells[m.id]?.ops ?? 0]))]);
  }
  const total = ws.addRow(["סה״כ", "", ...shownMetrics.flatMap((m): (string | number)[] => (rep.unavailable.includes(m.id) ? ["לא זמין", "לא זמין"] : [rep.totals[m.id]?.books ?? 0, rep.totals[m.id]?.ops ?? 0]))]);
  total.font = { bold: true };
  ws.getColumn(1).width = 24;
  ws.getColumn(2).width = 12;
  for (let c = 3; c <= head.length; c++) ws.getColumn(c).width = 16;
  ws.addRow([]);
  ws.addRow(["הערה: ספר ייחודי נספר פעם אחת בתקופה, ופעולות נספרות כל אחת. פעולות AI אוטומטיות ופעולות מפקידים אינן נכללות בעובדים."]);
  for (const id of rep.unavailable) ws.addRow([`הנתון "${METRICS.find((m) => m.id === id)?.label}" אינו זמין: אין נתונים מתועדים`]);
  for (const [id, since] of Object.entries(rep.partial)) ws.addRow([`הנתון "${METRICS.find((m) => m.id === id)?.label}" זמין רק מ-${since}`]);

  const detail = wb.addWorksheet("פירוט פעולות", { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
  detail.addRow(["זמן (שעון ישראל)", "עובד", "מדד", "מספר ספר", "שם הספר", "הערה"]).font = { bold: true };
  const r = resolveRange(f);
  const { events } = await loadEvents(user.organizationId, r);
  const users = new Map((await db.user.findMany({ where: { organizationId: user.organizationId }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const allowed = new Set(rep.users.map((u) => u.id));
  const rows = events.filter((e) => allowed.has(e.userId) && (!f.metric || e.metric === f.metric)).sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, 50_000);
  const books = new Map((await db.inventoryItem.findMany({ where: { id: { in: [...new Set(rows.map((e) => e.itemId).filter((x): x is string => !!x))].slice(0, 20_000) } }, select: { id: true, inventoryNumber: true, title: true } })).map((i) => [i.id, i]));
  for (const e of rows) {
    detail.addRow([
      e.at.toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" }),
      users.get(e.userId) ?? "",
      METRICS.find((m) => m.id === e.metric)?.label ?? e.metric,
      e.itemId ? (books.get(e.itemId)?.inventoryNumber ?? "") : "",
      e.itemId ? (books.get(e.itemId)?.title ?? "") : "",
      [e.note, e.repeat ? "אישור חוזר" : null, e.cancelled ? "בוטל / נמחק אחר כך" : null].filter(Boolean).join(" · "),
    ]);
  }
  detail.getColumn(1).width = 22;
  detail.getColumn(2).width = 20;
  detail.getColumn(3).width = 26;
  detail.getColumn(4).width = 14;
  detail.getColumn(5).width = 50;
  detail.getColumn(6).width = 28;

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, filename: `תפוקת-עובדים-${rep.range.fromDate}${rep.range.fromDate === rep.range.toDate ? "" : `_${rep.range.toDate}`}.xlsx` };
}
