/**
 * READ-ONLY report of books that are already in a catalog or already approved although their photography is not
 * complete (the photography rule: src/lib/photo-gate.ts). It changes nothing: nobody is removed from a catalog, no
 * status is touched. The decision about each book is a person's.
 *
 *   npx tsx --conditions=react-server scripts/photo-gate-report.ts [--csv out.csv] [--limit 30]
 *
 * "Not complete" = the same test the system enforces (server/services/photo-readiness.ts): status COMPLETED, a verified
 * main file on at least one live photo, no unfinished upload, no unfinished image processing, no active capture session.
 */
import { writeFileSync } from "node:fs";
import { db } from "../src/server/db";
import { photoReadinessMany } from "../src/server/services/photo-readiness";

async function main() {
  const args = process.argv.slice(2);
  const csv = args.includes("--csv") ? args[args.indexOf("--csv") + 1] : null;
  const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : 30;

  const items = await db.inventoryItem.findMany({
    where: {
      deletionRequestedAt: null,
      OR: [{ reviewStatus: "APPROVED" }, { lotMemberships: { some: { isActive: true, removedAt: null } } }],
    },
    select: {
      id: true,
      inventoryNumber: true,
      title: true,
      photoStatus: true,
      photoCount: true,
      reviewStatus: true,
      commercialStatus: true,
      lotMemberships: { where: { isActive: true, removedAt: null }, select: { lot: { select: { lotNumber: true, catalog: { select: { number: true, name: true, status: true } } } } } },
    },
    orderBy: { serial: "asc" },
  });
  const readiness = new Map<string, Awaited<ReturnType<typeof photoReadinessMany>>>();
  const chunks: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i += 500) {
    const part = items.slice(i, i + 500);
    readiness.set(String(i), await photoReadinessMany(part.map((x) => x.id), db, { action: "assign" }));
  }
  const rdy = (id: string) => [...readiness.values()].map((m) => m.get(id)).find(Boolean)!;

  let inCatalog = 0;
  let approved = 0;
  let both = 0;
  const byCode = new Map<string, number>();
  for (const it of items) {
    const r = rdy(it.id);
    if (r.ready) continue;
    const inCat = it.lotMemberships.length > 0;
    const appr = it.reviewStatus === "APPROVED";
    if (inCat) inCatalog++;
    if (appr) approved++;
    if (inCat && appr) both++;
    byCode.set(r.code ?? "?", (byCode.get(r.code ?? "?") ?? 0) + 1);
    chunks.push({
      inventoryNumber: it.inventoryNumber,
      title: it.title,
      photoStatus: it.photoStatus,
      photoCount: it.photoCount,
      reviewStatus: it.reviewStatus,
      commercialStatus: it.commercialStatus,
      catalog: it.lotMemberships.map((m) => `${m.lot.catalog.number} (${m.lot.catalog.status}) פריט ${m.lot.lotNumber}`).join(" | "),
      code: r.code,
      reason: r.reason,
    });
  }
  console.log(`books checked (approved or in a catalog): ${items.length}`);
  console.log(`not photography-complete: ${chunks.length}  (in a catalog: ${inCatalog} · approved: ${approved} · both: ${both})`);
  for (const [k, n] of byCode) console.log(`  ${k}: ${n}`);
  for (const row of chunks.slice(0, limit)) console.log(`  ${row.inventoryNumber} · ${row.photoStatus} · ${row.reviewStatus} · ${row.catalog || "—"} · ${row.title}`);
  if (chunks.length > limit) console.log(`  … ${chunks.length - limit} more (use --csv)`);
  if (csv) {
    const head = Object.keys(chunks[0] ?? { inventoryNumber: "" });
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    writeFileSync(csv, "﻿" + [head.join(","), ...chunks.map((r) => head.map((h) => esc(r[h])).join(","))].join("\n"), "utf8");
    console.log(`written ${csv}`);
  }
}

main().finally(() => db.$disconnect());
