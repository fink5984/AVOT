import "server-only";
import { db } from "../db";
import { log } from "../log";
import { noteConnectionError, platformFor } from "./connection";
import { PlatformError } from "./platform";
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
  for (const sale of sales) {
    // a connection that needs a person (code, password) is not hammered
    if (["AUTH_FAILED", "MFA_REQUIRED", "STALE_CLIENT"].includes(sale.connection.status)) continue;
    try {
      const remote = await onPlatform(sale.connectionId, () => platformFor(sale.connection, { writes: false }).platform.getSale(sale.externalId));
      if (remote) await recordPublication(sale.catalogId, remote.published);
    } catch (err) {
      if (err instanceof PlatformError) await noteConnectionError(sale.connectionId, err);
      log.warn("bidspirit publication check failed", { saleId: sale.id, err: err instanceof Error ? err.message : String(err) });
    }
  }
}
