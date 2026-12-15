import "server-only";
import { db } from "../db";
import { log } from "../log";
import { platformFor } from "./connection";
import { onPlatform } from "./sales";

/*
 * "הקטלוג פורסם": the catalog is published when the admin console's "Publish catalog" button moved the sale out of PENDING
 * (READY, then LIVE, ENDED). AVOT never presses it - the person does, on Bidspirit - so AVOT LEARNS it by reading the sale.
 * Nothing runs on a timer of its own. The sale is read at the moments that matter anyway:
 *   - every synchronization reads it first (sync.ts);
 *   - the hourly safety look of the automatic synchronization (auto.ts) reads all linked sales, ONE request per connection;
 *   - a person (or a consignor) who tries to change a lot of a linked catalog that is not known to be published: the guard
 *     reads the sale first, at most once in ten minutes per catalog (so an edit is never allowed past a publication that
 *     happened a moment ago, and an idle system sends nothing).
 * The answer is kept on the catalog; "unknown" changes nothing.
 */

const GUARD_MAX_AGE_MS = 10 * 60_000;
const lastLook = new Map<string, number>();

export async function recordPublication(catalogId: string, published: boolean | null): Promise<void> {
  if (published === null) return;
  lastLook.set(catalogId, Date.now());
  // the first time it was seen stays; a catalog taken back ("Unpublish catalog") opens again
  if (published) await db.catalog.updateMany({ where: { id: catalogId, publishedAt: null }, data: { publishedAt: new Date() } });
  else await db.catalog.updateMany({ where: { id: catalogId, publishedAt: { not: null } }, data: { publishedAt: null } });
}

const WATCHED = (now: Date) => ({
  unlinkedAt: null,
  catalog: { status: { not: "ARCHIVED" as const }, OR: [{ saleDate: null }, { saleDate: { gte: new Date(now.getTime() - 24 * 3600_000) } }] },
});

async function lookAt(group: { connection: Parameters<typeof platformFor>[0]; catalogId: string; externalId: string }[]) {
  const connection = group[0]!.connection;
  // a connection that needs a person (code, password) is not hammered
  if (["AUTH_FAILED", "MFA_REQUIRED", "STALE_CLIENT"].includes(connection.status)) return;
  await onPlatform(connection.id, async () => {
    const { platform } = platformFor(connection, { writes: false });
    const list = new Map((await platform.listSales()).map((s) => [s.id, s]));
    for (const g of group) {
      const sale = list.get(g.externalId);
      if (!sale) continue;
      // the list answers with the sale's state; its own page only when the list does not say
      const catalogPublished = sale.catalogPublished ?? (await platform.getSale(g.externalId))?.catalogPublished ?? null;
      await recordPublication(g.catalogId, catalogPublished);
    }
  });
}

/** The hourly look: every linked sale that may still change, ONE list request per connection. */
export async function refreshPublication(now = new Date()): Promise<void> {
  const sales = await db.externalSale.findMany({ where: WATCHED(now), include: { connection: true } });
  const byConnection = new Map<string, typeof sales>();
  for (const s of sales) byConnection.set(s.connectionId, [...(byConnection.get(s.connectionId) ?? []), s]);
  for (const group of byConnection.values()) {
    await lookAt(group).catch((err) => log.warn("bidspirit publication look failed", { connectionId: group[0]!.connectionId, err: err instanceof Error ? err.message : String(err) }));
  }
}

/**
 * For a guard that is about to allow a change: if the catalog is linked to a sale and not known to be published, read the
 * sale (at most once in ten minutes). Never throws and never waits for a failing platform for long: a failed look changes nothing.
 */
export async function freshenPublication(catalogId: string): Promise<void> {
  if ((lastLook.get(catalogId) ?? 0) > Date.now() - GUARD_MAX_AGE_MS) return;
  lastLook.set(catalogId, Date.now());
  try {
    const sale = await db.externalSale.findFirst({ where: { catalogId, unlinkedAt: null, catalog: { publishedAt: null, status: { not: "ARCHIVED" } } }, include: { connection: true } });
    if (!sale) return;
    await lookAt([sale]);
  } catch (err) {
    log.warn("bidspirit publication look failed", { catalogId, err: err instanceof Error ? err.message : String(err) });
  }
}
