/**
 * One-time completion: chooses Bidspirit tags for books that went through the whole AI preparation (they have
 * categories) and have no tags yet. One small request per book. Without "apply" it only counts.
 *
 *   npx dotenv -e .env.local -- tsx --conditions=react-server scripts/bidspirit-tags.ts [apply]
 */
import { db } from "../src/server/db";
import { tagBook } from "../src/server/bidspirit/tag-choice";

const PARALLEL = 3;

async function main() {
  const books = await db.inventoryItem.findMany({
    where: { deletionRequestedAt: null, bidspiritTagsManual: false, bidspiritTags: { isEmpty: true }, categories: { some: {} } },
    select: { id: true, organizationId: true, inventoryNumber: true },
    orderBy: { inventoryNumber: "asc" },
  });
  console.log(`books to tag: ${books.length}`);
  if (process.argv[2] !== "apply") return;
  let next = 0;
  let done = 0;
  let failed = 0;
  let cost = 0;
  const counts = new Map<string, number>();
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let i = next++; i < books.length; i = next++) {
        const book = books[i]!;
        try {
          const r = await tagBook(book.organizationId, book.id, "backfill");
          if (r?.tags.length) {
            done++;
            for (const t of r.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
          } else failed++;
          cost += r?.costUsd ?? 0;
        } catch (err) {
          failed++;
          console.log(`  ${book.inventoryNumber}: ${err instanceof Error ? err.message.slice(0, 160) : "error"}`);
          // the same refusal for every book (key, quota): stop instead of asking hundreds of times
          if (done === 0 && failed >= 5) next = books.length;
        }
        if ((done + failed) % 25 === 0) console.log(`  ${done + failed}/${books.length} · tagged ${done} · failed ${failed} · $${cost.toFixed(3)}`);
      }
    }),
  );
  console.log(`tagged ${done}, failed ${failed}, cost $${cost.toFixed(3)}`);
  console.log([...counts].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}=${n}`).join(", "));
}

main()
  .catch((err) => {
    console.log(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
