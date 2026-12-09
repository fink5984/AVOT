/**
 * The wide (Bidspirit) picture for the covers that were made before there was one: for each design that is final and has
 * none, clears its fingerprint and queues a normal background render (the ordinary cover without a lot number, and the wide
 * one, in one job; no AI call). The server draws them (never this computer: the internet filter here alters some images).
 * Nothing is sent to Bidspirit by this; each lot is updated by the automatic synchronization when its wide picture exists.
 *
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/design-wide-backfill.ts            (count only)
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/design-wide-backfill.ts apply [how many]
 */
import { db } from "../src/server/db";
import { designsWithoutWide } from "../src/server/services/designs";
import { enqueueJob } from "../src/server/jobs/queue";
import { PRIORITY } from "../src/server/jobs/lanes";

async function main() {
  const apply = process.argv[2] === "apply";
  // "apply 1": only the first design (to see the server's answer before the rest)
  const limit = Number(process.argv[3]) || Infinity;
  for (const org of await db.organization.findMany({ select: { id: true, name: true } })) {
    const ids = (await designsWithoutWide(org.id)).slice(0, limit);
    console.log(`${org.name}: ${ids.length} covers ${apply ? "to queue" : "without a wide picture"}`);
    if (!apply) continue;
    for (const designId of ids) {
      // the final image stays published until the new one is ready: only the fingerprint is cleared
      await db.itemDesign.update({ where: { id: designId }, data: { inputHash: null } });
      await enqueueJob({ organizationId: org.id, type: "DESIGN_RENDER", payload: { designId, mode: "final" }, priority: PRIORITY.backfill, createdById: null, dedupe: "designId" });
    }
    console.log("queued", ids.length);
  }
  await db.$disconnect();
}
main().catch(async (err) => {
  console.log(err instanceof Error ? err.message : err);
  await db.$disconnect();
  process.exit(1);
});
