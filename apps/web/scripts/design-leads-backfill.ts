/**
 * The big words for the covers that were made before there were any: for each final cover whose big words were not made for
 * its approved text, queues an ordinary background render. The server makes the words (one short text call each, about half a
 * cent), then draws the ordinary and the wide cover again. Nothing is sent to Bidspirit by this; each lot is updated by the
 * automatic synchronization once its new wide picture exists. A word a person chose by hand is never replaced.
 *
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/design-leads-backfill.ts                (count only)
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/design-leads-backfill.ts apply [how many]
 */
import { db } from "../src/server/db";
import { designsWithoutLeads } from "../src/server/services/designs";
import { enqueueJob } from "../src/server/jobs/queue";
import { PRIORITY } from "../src/server/jobs/lanes";

async function main() {
  const apply = process.argv[2] === "apply";
  const limit = Number(process.argv[3]) || Infinity;
  for (const org of await db.organization.findMany({ select: { id: true, name: true } })) {
    const ids = (await designsWithoutLeads(org.id)).slice(0, limit);
    console.log(`${org.name}: ${ids.length} covers ${apply ? "to queue" : "without big words"}`);
    if (!apply) continue;
    for (const designId of ids) {
      // the final image stays published until the new one is ready: only the fingerprints are cleared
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
