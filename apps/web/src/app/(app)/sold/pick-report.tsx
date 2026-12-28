"use client";

import { useState } from "react";
import { Download, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";

interface Row {
  seq: number;
  location: string;
  inventoryNumber: string;
  title: string;
  lotNumber: number | null;
  catalog: string;
  buyer: string;
}

const esc = (v: string | number | null) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** walking place: "עמודה 5 · מדף 5" (the warehouse name is the same for everyone) */
const place = (l: string) => l.split(" · ").slice(1).join(" · ") || l;

/** "דוח ליקוט": opens a window with the books to pick in shelf order, with print and the Excel download. */
export function PickReportButton({ catalogIds }: { catalogIds: string[] }) {
  const toast = useToast();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const qs = catalogIds.length ? `catalogId=${catalogIds.join(",")}` : "";

  async function show() {
    setBusy(true);
    try {
      const r = await api<{ rows: Row[] }>(`/api/picks/report?format=json${qs ? `&${qs}` : ""}`);
      setRows(r.rows);
      setOpen(true);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function print() {
    if (!rows) return;
    const w = window.open("", "_blank", "width=900,height=700");
    if (!w) {
      toast.error("הדפדפן חסם את חלון ההדפסה. יש לאשר חלונות קופצים לאתר");
      return;
    }
    const day = new Date().toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem" });
    let lastPlace = "";
    const body = rows
      .map((r) => {
        const p = place(r.location);
        const head = p !== lastPlace ? `<tr class="place"><td colspan="6">${esc(p)}</td></tr>` : "";
        lastPlace = p;
        return `${head}<tr><td>${r.seq}</td><td class="n">${esc(r.inventoryNumber)}</td><td>${esc(r.title)}</td><td>${esc(r.lotNumber)}</td><td>${esc(r.buyer)}</td><td class="box">☐</td></tr>`;
      })
      .join("");
    w.document.write(`<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>דוח ליקוט</title><style>
body{font-family:Arial,sans-serif;margin:16px;color:#111}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 12px;color:#555;font-size:12px}
table{width:100%;border-collapse:collapse;font-size:12.5px}th,td{border-bottom:1px solid #ccc;padding:4px 6px;text-align:right}th{background:#f1f1f1}
tr.place td{background:#e9e9e9;font-weight:bold;font-size:13.5px;border-top:2px solid #888}.n{font-family:monospace;white-space:nowrap}.box{font-size:18px;text-align:center;width:30px}
tr{page-break-inside:avoid}</style></head><body><h1>דוח ליקוט · לפי סדר המדפים</h1><p>${esc(day)} · ${rows.length} ספרים</p>
<table><thead><tr><th>#</th><th>מספר קטלוגי</th><th>שם הספר</th><th>לוט</th><th>קונה</th><th>לוקט</th></tr></thead><tbody>${body}</tbody></table>
<script>window.onload=function(){window.print()}<\/script></body></html>`);
    w.document.close();
  }

  let lastPlace = "";
  return (
    <>
      <Button size="sm" className="ms-auto" loading={busy} icon={<Printer />} onClick={() => void show()} data-testid="pick-report" title="כל הספרים שממתינים לליקוט, לפי סדר המדפים">
        דוח ליקוט
      </Button>
      {open && rows && (
        <Dialog
          open
          onClose={() => setOpen(false)}
          width="lg"
          title={`דוח ליקוט · ${rows.length} ספרים`}
          footer={
            <>
              <a href={`/api/picks/report${qs ? `?${qs}` : ""}`} className="inline-flex h-9 items-center gap-1.5 rounded-md border border-rule-strong px-3.5 text-[13.5px] font-medium hover:bg-stone-2">
                <Download className="size-4" aria-hidden /> אקסל
              </a>
              <Button onClick={() => setOpen(false)}>סגירה</Button>
              <Button variant="primary" icon={<Printer />} disabled={rows.length === 0} onClick={print}>
                הדפסה
              </Button>
            </>
          }
        >
          {rows.length === 0 ? (
            <p className="py-6 text-center text-muted">אין ספרים שממתינים לליקוט.</p>
          ) : (
            <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-rule text-[13px]">
              <table className="w-full">
                <thead className="sticky top-0 bg-stone-2 text-[12px] text-muted">
                  <tr>
                    <th className="px-2 py-2 text-start font-medium">#</th>
                    <th className="px-2 py-2 text-start font-medium">מספר קטלוגי</th>
                    <th className="px-2 py-2 text-start font-medium">שם הספר</th>
                    <th className="px-2 py-2 text-start font-medium">לוט</th>
                    <th className="px-2 py-2 text-start font-medium">קונה</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const p = place(r.location);
                    const head = p !== lastPlace;
                    lastPlace = p;
                    return [
                      head && (
                        <tr key={`p${r.seq}`} className="bg-stone-2/70">
                          <td colSpan={5} className="px-2 py-1.5 font-semibold">
                            {p}
                          </td>
                        </tr>
                      ),
                      <tr key={r.seq} className="border-t border-rule align-top">
                        <td className="num px-2 py-1.5 text-muted">{r.seq}</td>
                        <td className="num px-2 py-1.5 font-mono">{r.inventoryNumber}</td>
                        <td className="px-2 py-1.5">{r.title}</td>
                        <td className="num px-2 py-1.5">{r.lotNumber ?? ""}</td>
                        <td className="px-2 py-1.5 text-[12px] text-muted">{r.buyer}</td>
                      </tr>,
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Dialog>
      )}
    </>
  );
}
