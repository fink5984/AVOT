/**
 * The controlled live trial of the Bidspirit integration. Reads only unless --write is given.
 *
 *   npm run bidspirit:smoke -w apps/web -- --house avot --auction 227
 *   npm run bidspirit:smoke -w apps/web -- --house avot --auction 227 --write --confirm 227
 *
 * The connection (address, account) is the one saved in Settings -> Integrations; nothing secret is passed on the
 * command line. See docs/bidspirit-integration.md.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "../src/server/db";
import { connectionOfHouse } from "../src/server/bidspirit/connection";
import { reportMarkdown, runSmoke } from "../src/server/bidspirit/smoke";

function args() {
  const out: Record<string, string | true> = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = true;
  }
  return out;
}

async function main() {
  const a = args();
  const slug = typeof a.house === "string" ? a.house : "avot";
  const houses = await db.auctionHouse.findMany({ where: { slug } });
  let connection = null;
  for (const h of houses) connection ??= await connectionOfHouse(h.id);
  if (!connection) throw new Error(`לבית המכירות "${slug}" אין חיבור שמור. הגדירו אותו קודם בהגדרות -> אינטגרציות.`);
  const report = await runSmoke({
    connection,
    saleId: typeof a.auction === "string" ? a.auction : undefined,
    write: a.write === true,
    confirm: typeof a.confirm === "string" ? a.confirm : undefined,
    assumeUnpublished: a["assume-unpublished"] === true,
    index: typeof a.index === "string" ? Number(a.index) : undefined,
    removeImage: a.remove === true,
    createSale: a["create-sale"] === true,
    seller: typeof a.seller === "string" ? a.seller : undefined,
    createSeller: a["create-seller"] === true,
    tags: a.tags === true,
    say: (line) => console.log(line),
  });
  const dir = path.resolve(process.cwd(), ".data", "bidspirit-smoke");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${report.startedAt.replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, reportMarkdown(report), "utf8");
  console.log(`\nהדוח נשמר: ${file}`);
  await db.$disconnect();
  process.exit(report.steps.some((s) => s.ok === false) ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await db.$disconnect();
  process.exit(1);
});
