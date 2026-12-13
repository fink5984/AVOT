import "server-only";
import { db } from "../db";
import type { UserPrincipal } from "../auth/principal";
import { brandMarks, embeddedFonts, renderPdf } from "../design/render";
import { formatUsd } from "@/lib/money";
import { formatRate } from "@/lib/commission";
import { financeEvents, need } from "./core";
import { getSettlement, PAYMENT_STATE_LABEL, SETTLEMENT_STATUS_LABEL, type SettlementDetail } from "./settlements";

/*
 * The settlement report of one consignor for one sale. Built from the settlement snapshot only, so it says the same
 * thing whenever it is produced. It is not a tax invoice.
 */

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const day = (iso: string | null) => (iso ? iso.slice(0, 10).split("-").reverse().join(".") : "—");
const usd = (v: string | null) => (v === null ? "—" : `<bdi dir="ltr">${esc(formatUsd(v))}</bdi>`);

interface Brand {
  name: string;
  color: string;
  accent: string;
  logo: string | null;
}

async function brandOf(houseId: string, name: string): Promise<Brand> {
  const house = await db.auctionHouse.findUnique({ where: { id: houseId } });
  // the logo file of the house we have; another house shows its name as a wordmark (its own logo URL is never fetched)
  const logo = house?.slug === "avot" ? (await brandMarks()).logo : null;
  return { name: house?.name ?? name, color: house?.primaryColor ?? "#1a1917", accent: house?.accentColor ?? "#cf4416", logo };
}

export function reportHtml(s: SettlementDetail, brand: Brand, fontsCss: string, producedAt: Date): string {
  const sold = s.lines.filter((l) => l.sold);
  const unsold = s.lines.filter((l) => !l.sold);
  const color = /^#[0-9a-f]{3,8}$/i.test(brand.color) ? brand.color : "#1a1917";
  const accent = /^#[0-9a-f]{3,8}$/i.test(brand.accent) ? brand.accent : "#cf4416";
  const payments = s.payments.filter((p) => p.status === "RECORDED");
  const row = (l: (typeof sold)[number]) => `<tr>
    <td class="n">${l.lotNumber}</td>
    <td class="n">${esc(l.inventoryNumber)}</td>
    <td>${esc(l.title)}${l.books.length > 1 ? `<div class="sub">לוט משולב: ${l.books.map((b) => `${esc(b.inventoryNumber)} ${esc(b.title)}`).join(" · ")}</div>` : ""}${l.sharePct ? `<div class="sub">חלק מוסכם בלוט משולב: ${esc(l.sharePct)}%</div>` : ""}</td>
    <td class="m">${usd(l.hammerPrice)}</td>
    <td class="n">${esc(formatRate(l.rate, "—"))}</td>
    <td class="m">${usd(l.commissionAmount)}</td>
    <td class="m strong">${usd(l.netAmount)}</td>
  </tr>`;
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:">
<title>דוח התחשבנות</title><style>${fontsCss}
*{box-sizing:border-box}
@media screen{body{max-width:900px;margin:0 auto!important;padding:28px!important}}
body{margin:0;font-family:'Heebo','Frank Ruhl Libre',Arial,sans-serif;color:#1a1917;font-size:11px;line-height:1.45}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid ${accent};padding-bottom:10px;margin-bottom:14px}
.logo img{height:52px} .logo span{font-family:'Frank Ruhl Libre',serif;font-size:30px;font-weight:700;color:${color}}
h1{font-family:'Frank Ruhl Libre',serif;font-size:20px;margin:0;color:${color}}
h2{font-size:13px;margin:18px 0 6px;color:${color}}
.facts{display:grid;grid-template-columns:repeat(3,1fr);gap:6px 18px;margin-bottom:8px}
.facts div span{display:block;color:#77736a;font-size:9.5px}
table{width:100%;border-collapse:collapse} thead{display:table-header-group} tr{break-inside:avoid}
th{background:#f3f1ec;text-align:right;font-weight:600;padding:5px 6px;border-bottom:1px solid #cfcabf}
td{padding:5px 6px;border-bottom:1px solid #e6e2d9;vertical-align:top}
.n{white-space:nowrap} .m{white-space:nowrap;text-align:left} th.m{text-align:left} .strong{font-weight:600}
.sub{color:#77736a;font-size:9.5px}
.sum{width:58%;margin-inline-start:auto;margin-top:12px;break-inside:avoid} .sum td{border-bottom:1px solid #e6e2d9}
.sum tr.total td{border-top:2px solid ${color};font-weight:700;font-size:13px}
.draft{display:inline-block;border:2px solid #b3261e;color:#b3261e;padding:2px 10px;font-weight:700;border-radius:4px}
.note{margin-top:18px;color:#77736a;font-size:9.5px}
</style></head><body>
<header>
  <div><h1>דוח התחשבנות למפקיד</h1>${s.status !== "APPROVED" ? `<span class="draft">${s.status === "DRAFT" ? "טיוטה - טרם אושרה" : "מבוטלת"}</span>` : ""}</div>
  <div class="logo">${brand.logo ? `<img src="${brand.logo}" alt="${esc(brand.name)}">` : `<span>${esc(brand.name)}</span>`}</div>
</header>
<div class="facts">
  <div><span>בית המכירות</span>${esc(brand.name)}</div>
  <div><span>מפקיד</span><b>${esc(s.consignorName)}</b></div>
  <div><span>מכירה</span>קטלוג ${esc(s.catalogNumber)} · ${esc(s.catalogName)}</div>
  <div><span>תאריך המכירה</span>${day(s.saleDate)}</div>
  <div><span>תאריך הפקת הדוח</span>${day(producedAt.toISOString())}</div>
  <div><span>מצב</span>${SETTLEMENT_STATUS_LABEL[s.status]}${s.number > 1 ? ` · התחשבנות משלימה מס׳ ${s.number}` : ""} · ${PAYMENT_STATE_LABEL[s.payment]}</div>
</div>
<h2>פריטים שנמכרו (${sold.length})</h2>
<table><thead><tr><th>לוט</th><th>מס׳ פריט</th><th>שם הפריט</th><th class="m">מחיר פטיש</th><th>עמלת מוכר</th><th class="m">לבית המכירות</th><th class="m">למפקיד</th></tr></thead>
<tbody>${sold.map(row).join("")}</tbody></table>
${unsold.length ? `<h2>פריטים שלא נמכרו (${unsold.length})</h2><table><thead><tr><th>לוט</th><th>מס׳ פריט</th><th>שם הפריט</th></tr></thead><tbody>${unsold.map((l) => `<tr><td class="n">${l.lotNumber}</td><td class="n">${esc(l.inventoryNumber)}</td><td>${esc(l.title)}</td></tr>`).join("")}</tbody></table>` : ""}
<table class="sum"><tbody>
  <tr><td>סך מחירי הפטיש</td><td class="m">${usd(s.hammerTotal)}</td></tr>
  <tr><td>סך עמלות המוכר לבית המכירות</td><td class="m">${usd(s.commissionTotal)}</td></tr>
  <tr><td>סכום נטו לפי תוצאות המכירה</td><td class="m">${usd(s.netTotal)}</td></tr>
  ${s.adjustmentRows.map((a) => `<tr><td>התאמה מאושרת (${day(a.at)}): ${esc(a.reason)}</td><td class="m">${usd(a.amount)}</td></tr>`).join("")}
  <tr><td>סך המגיע למפקיד</td><td class="m strong">${usd(s.owed)}</td></tr>
  ${payments.map((p) => `<tr><td>שולם ב-${day(p.paidAt)}${p.method ? ` · ${esc(p.method)}` : ""}${p.reference ? ` · אסמכתה ${esc(p.reference)}` : ""}</td><td class="m">${usd(p.amount)}</td></tr>`).join("")}
  <tr class="total"><td>יתרה לתשלום (${esc(s.currency)})</td><td class="m">${usd(s.balance)}</td></tr>
</tbody></table>
<p class="note">עמלת המוכר היא האחוז ממחיר הפטיש שבית המכירות מנכה מהסכום המגיע למפקיד. עמלת הקונה נגבית מהקונה בנפרד ואינה משפיעה על הסכומים בדוח זה. הדוח אינו חשבונית מס ואינו מסמך מס.</p>
</body></html>`;
}

async function build(user: UserPrincipal, id: string) {
  need(user, "settlement.report");
  const s = await getSettlement(user, id);
  const html = reportHtml(s, await brandOf(s.auctionHouseId, s.houseName), await embeddedFonts(), new Date());
  return { s, html };
}

export const previewReport = async (user: UserPrincipal, id: string) => (await build(user, id)).html;

export async function settlementPdf(user: UserPrincipal, id: string) {
  const { s, html } = await build(user, id);
  const pdf = await renderPdf(html, { footer: "דוח התחשבנות" });
  await financeEvents(db, user, [{ action: "settlement.report_produced", consignorId: s.consignorId, settlementId: s.id, after: { version: s.version, status: s.status } }]);
  return { pdf, fileName: `התחשבנות ${s.consignorName} - קטלוג ${s.catalogNumber}.pdf` };
}
