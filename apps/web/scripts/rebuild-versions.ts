/**
 * "היסטוריית גרסאות" for the time before versions were saved: every change and every approval of each book, rebuilt
 * from the activity log and the AI runs (see src/server/services/item-versions-rebuild.ts). Without --apply it only
 * READS and prints what it would save.
 *
 *   npx tsx --conditions=react-server scripts/rebuild-versions.ts [--apply] [--item <inventoryNumber>] [--verbose]
 *
 * Safe to run again: a book's earlier rebuilt versions are replaced, and anything saved live is never touched.
 */
import { db } from "../src/server/db";
import { rebuildItemVersions, sameDescriptionFormat } from "../src/server/services/item-versions-rebuild";

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const verbose = args.includes("--verbose");
  const one = args.includes("--item") ? args[args.indexOf("--item") + 1] : null;
  const items = await db.inventoryItem.findMany({ select: { id: true, inventoryNumber: true, title: true }, orderBy: { inventoryNumber: "asc" } });
  const list = one ? items.filter((i) => i.inventoryNumber === one || i.inventoryNumber.endsWith(one)) : items;
  let edits = 0, approvals = 0, saved = 0, skipped = 0, gapBooks = 0, noFormat = 0;
  const reasons = new Map<string, number>();
  for (const it of list) {
    const r = await rebuildItemVersions(it.id, { write: apply });
    edits += r.versions.filter((v) => v.kind === "EDIT").length;
    approvals += r.versions.filter((v) => v.kind === "APPROVED").length;
    saved += r.added;
    skipped += r.skipped.length;
    noFormat += r.versions.filter((v) => !v.formatKnown).length;
    if (r.mismatches.length) gapBooks++;
    for (const s of r.skipped) reasons.set(s.reason.replace(/ \(.*/, ""), (reasons.get(s.reason.replace(/ \(.*/, "")) ?? 0) + 1);
    if (verbose || one) {
      const sameAsNow = (v: (typeof r.versions)[number]) => Object.keys(v.values).every((k) => (v.values as Record<string, unknown>)[k] === (r.current.values as Record<string, unknown>)[k]) && sameDescriptionFormat(v.textFormat, r.current.textFormat);
      console.log(`\n${it.inventoryNumber} ${it.title}: ${r.versions.length} rebuilt, ${r.skipped.length} skipped`);
      for (const v of r.versions) console.log(`  ✓ ${v.at.toISOString()} ${v.kind}${v.source ? `:${v.source}` : ""} format ${v.formatKnown ? "known" : "UNKNOWN"}${sameAsNow(v) ? "  = identical to the book now" : ""}`);
      for (const s of r.skipped) console.log(`  ✗ ${s.at.toISOString()} ${s.reason}`);
      for (const m of r.mismatches) console.log(`  ! mismatch ${m.field} at ${m.where} ${m.at.toISOString()}`);
    }
  }
  console.log(`\nbooks ${list.length} · changes rebuilt ${edits} · approvals rebuilt ${approvals} · formatting unknown in ${noFormat} · ${apply ? `saved ${saved}` : `would save ${saved}`} · skipped ${skipped} · books with a log gap ${gapBooks}`);
  for (const [k, n] of reasons) console.log(`  skipped: ${k} × ${n}`);
  if (!apply) console.log("(read only: nothing written; add --apply to save)");
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => db.$disconnect());
