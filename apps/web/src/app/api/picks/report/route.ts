import ExcelJS from "exceljs";
import { authenticateUser } from "@/server/auth/principal";
import { contentDisposition, json, route } from "@/server/http";
import { pickReport } from "@/server/services/picking";
import { parseIdList } from "@/lib/search-text";

export const runtime = "nodejs";

/** The picking paper: every book waiting to be picked, in shelf order (not buyer order). Optional catalog filter. */
export const GET = route(async (req) => {
  const user = await authenticateUser(req, "warehouse.view");
  const catalogIds = parseIdList(new URL(req.url).searchParams.get("catalogId") ?? undefined);
  const rows = await pickReport(user.organizationId, { catalogIds });
  if (new URL(req.url).searchParams.get("format") === "json") return json({ rows });
  const wb = new ExcelJS.Workbook();
  wb.creator = "AVOT";
  const ws = wb.addWorksheet("ליקוט", { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }], pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  ws.addRow(["#", "מיקום (עמודה · מדף)", "מספר קטלוגי", "שם הספר", "לוט", "קטלוג", "קונה", "לוקט"]).font = { bold: true };
  for (const r of rows) ws.addRow([r.seq, r.location.split(" · ").slice(1).join(" · ") || r.location, r.inventoryNumber, r.title, r.lotNumber ?? "", r.catalog, r.buyer, ""]);
  [6, 26, 16, 54, 8, 22, 28, 8].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
  return new Response(new Uint8Array(buffer), {
    headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": contentDisposition(`דוח ליקוט ${day}.xlsx`), "cache-control": "no-store" },
  });
});
