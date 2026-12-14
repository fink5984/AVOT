import "server-only";
import { db } from "../db";
import { log } from "../log";
import { platformFor } from "./connection";
import { onPlatform } from "./sales";

/*
 * "הקטלוג פורסם לציבור": AVOT never publishes a sale - it is done on Bidspirit's own screens - so the system learns it by
 * READING the linked sale (publishedToPortal, or a sale that left "PENDING"): whenever a sync or a link reads it, and on
 * this look every few minutes. The answer is kept on the catalog; "unknown" changes nothing.
 */

export const PUBLICATION_INTERVAL_MS = 5 * 60_000;

export async function recordPublication(catalogId: string, published: boolean | null): Promise<void> {
  if (published === null) return;
  // the first time it was seen stays; a sale taken off the site opens again
  if (published) await db.catalog.updateMany({ where: { id: catalogId, publishedAt: null }, data: { publishedAt: new Date() } });
  else await db.catalog.updateMany({ where: { id: catalogId, publishedAt: { not: null } }, data: { publishedAt: null } });
}

/** Reads every linked sale that may still change (its sale day has not passed: from that day the catalog is locked anyway). */
export async function refreshPublication(now = new Date()): Promise<void> {
  const sales = await db.externalSale.findMany({
    where: { unlinkedAt: null, catalog: { status: { not: "ARCHIVED" }, OR: [{ saleDate: null }, { saleDate: { gte: new Date(now.getTime() - 24 * 3600_000) } }] } },
    include: { connection: true },
  });
  // ONE list request per connection, however many catalogs it has; a sale's own page only if the list does not say
  const byConnection = new Map<string, typeof sales>();
  for (const s of sales) byConnection.set(s.connectionId, [...(byConnection.get(s.connectionId) ?? []), s]);
  for (const group of byConnection.values()) {
    const connection = group[0]!.connection;
    // a connection that needs a person (code, password) is not hammered
    if (["AUTH_FAILED", "MFA_REQUIRED", "STALE_CLIENT"].includes(connection.status)) continue;
    try {
      await onPlatform(connection.id, async () => {
        const { platform } = platformFor(connection, { writes: false });
        const list = new Map((await platform.listSales()).map((s) => [s.id, s]));
        for (const sale of group) {
          const published = list.get(sale.externalId)?.published ?? (await platform.getSale(sale.externalId))?.published ?? null;
          await recordPublication(sale.catalogId, published);
        }
      });
    } catch (err) {
      log.warn("bidspirit publication check failed", { connectionId: connection.id, err: err instanceof Error ? err.message : String(err) });
    }
  }
}
