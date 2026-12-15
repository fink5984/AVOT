/**
 * Pulls the Bidspirit user list into the customer list. A rehearsal unless --apply is given (the rehearsal runs the whole
 * import inside a transaction and rolls it back). Reads from Bidspirit only.
 *
 *   npm run bidspirit:customers -w apps/web                      rehearsal, everyone
 *   npm run bidspirit:customers -w apps/web -- --recent          rehearsal, only people not yet known
 *   npm run bidspirit:customers -w apps/web -- --apply           writes (a local database only, unless --allow-remote)
 */
import { db } from "../src/server/db";
import type { UserPrincipal } from "../src/server/auth/principal";
import { importBidspiritCustomers, pullBidspiritDetails } from "../src/server/bidspirit/customers";

async function main() {
  const a = new Set(process.argv.slice(2));
  const lim = process.argv.indexOf("--limit");
  const apply = a.has("--apply");
  const host = new URL(process.env.DATABASE_URL!).hostname;
  if (apply && !["127.0.0.1", "localhost"].includes(host) && !a.has("--allow-remote")) throw new Error(`הכתיבה מותרת רק למסד מקומי (המסד הנוכחי: ${host}). להרצה מרוחקת הוסיפו --allow-remote`);
  const slug = "avot";
  const house = await db.auctionHouse.findFirstOrThrow({ where: { slug } });
  const row = await db.user.findFirstOrThrow({ where: { organizationId: house.organizationId, role: "ADMIN", status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
  const user = { kind: "user", userId: row.id, organizationId: row.organizationId, role: "ADMIN", name: row.name, email: row.email, houseIds: null, extraPermissions: [] } as unknown as UserPrincipal;
  if (a.has("--details")) {
    if (!["127.0.0.1", "localhost"].includes(host) && !a.has("--allow-remote")) throw new Error(`הכתיבה מותרת רק למסד מקומי (המסד הנוכחי: ${host}). להרצה מרוחקת הוסיפו --allow-remote`);
    const d = await pullBidspiritDetails(user, house.id, { again: a.has("--again"), limit: lim > 0 ? Number(process.argv[lim + 1]) : undefined, say: (l) => console.log(l) });
    console.log(`פרטים מלאים: ${d.fetched} מתוך ${d.total} · נכשלו: ${d.failed.length}`);
    for (const f of d.failed.slice(0, 20)) console.log(`  ${f.bidspiritId}: ${f.reason}`);
    await db.$disconnect();
    return;
  }
  const rep = await importBidspiritCustomers(user, house.id, { apply, recentOnly: a.has("--recent"), approvedOnly: a.has("--approved-only"), limit: lim > 0 ? Number(process.argv[lim + 1]) : undefined });
  console.log(`מסד: ${host} · ${apply ? "נכתב" : "חזרה בלבד, לא נכתב דבר"}`);
  console.log(`בביטספיריט: ${rep.total} · נקראו: ${rep.read} · חדשים: ${rep.created} · חוברו ללקוח קיים: ${rep.linked} · עודכנו: ${rep.updated} · ללא שינוי: ${rep.unchanged} · דולגו: ${rep.skipped} · לבדיקה ידנית: ${rep.review.length}`);
  console.log("מצבי אישור:", JSON.stringify(rep.approvals));
  for (const r of rep.review.slice(0, 30)) console.log(`  לבדיקה: ${r.bidspiritId} ${r.name} - ${r.reason}`);
  await db.$disconnect();
}
main().catch(async (e) => { console.error(e instanceof Error ? e.message : e); await db.$disconnect(); process.exit(1); });
