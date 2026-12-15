import "server-only";
import { db, type Tx } from "../db";

/*
 * Where one of the consignor's books stands with the sales, and so whether the consignor may still change it:
 *  - no catalog: open;
 *  - in a catalog before its sale day: open;
 *  - "קטלוג פעיל" - published to the public on Bidspirit, or from the sale day on, or offered: locked (title,
 *    description, approval, price);
 *  - not sold (marked unsold, or released from the sale): open again;
 *  - sold: locked.
 * The day is the day in Israel.
 */

export type SaleKind = "none" | "upcoming" | "live" | "unsold" | "sold";

export const israelToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

/** A catalog in front of the public: published on Bidspirit, or the sale day has come. */
export const catalogIsPublic = (c: { publishedAt: Date | null; saleDate: Date | null }) => {
  const day = c.saleDate?.toISOString().slice(0, 10);
  return !!c.publishedAt || (!!day && day <= israelToday());
};

/** In front of the public and the sale not finished: such a catalog cannot be archived or deleted. */
export const catalogIsFrozen = (c: { publishedAt: Date | null; saleDate: Date | null; saleFinishedAt: Date | null }) => catalogIsPublic(c) && !c.saleFinishedAt;
export const CATALOG_FROZEN_MESSAGE = "הקטלוג פורסם לציבור ועוד לא הסתיימה המכירה: אי אפשר להעביר אותו לארכיון או למחוק אותו.";

export const SALE_LOCK_MESSAGE: Partial<Record<SaleKind, string>> = {
  live: "הקטלוג פורסם לציבור (או שהגיע יום המכירה), ולכן אי אפשר לשנות את הספר. אם לא יימכר, הוא ייפתח שוב לעריכה.",
  sold: "הספר נמכר, ולכן אי אפשר לשנות אותו.",
};

const lotSelect = {
  id: true,
  lotNumber: true,
  startingPrice: true,
  priceVersion: true,
  commercialStatus: true,
  assignmentStatus: true,
  catalog: { select: { number: true, name: true, saleDate: true, status: true, publishedAt: true, auctionHouse: { select: { name: true } } } },
} as const;

export async function saleState(orgId: string, item: { id: string; commercialStatus: string }, tx: Tx = db) {
  const memberships = await tx.lotMember.findMany({
    where: { inventoryItemId: item.id, organizationId: orgId, removedAt: null, lot: { mergedIntoLotId: null } },
    orderBy: { addedAt: "desc" },
    select: { isActive: true, lot: { select: lotSelect } },
  });
  const active = memberships.find((m) => m.isActive && m.lot.assignmentStatus === "ACTIVE")?.lot ?? null;
  const past = (status: string) => memberships.find((m) => m.lot.commercialStatus === status)?.lot ?? null;
  let kind: SaleKind;
  let lot = active;
  if (item.commercialStatus === "SOLD" || active?.commercialStatus === "SOLD") {
    kind = "sold";
    lot = active ?? past("SOLD");
  } else if (!active) {
    lot = past("UNSOLD");
    kind = lot && memberships[0]?.lot.id === lot.id ? "unsold" : "none";
    if (kind === "none") lot = null;
  } else if (active.commercialStatus === "UNSOLD") {
    kind = "unsold";
  } else if (active.commercialStatus === "WITHDRAWN") {
    kind = "none";
    lot = null;
  } else {
    const day = active.catalog.saleDate?.toISOString().slice(0, 10);
    kind = active.commercialStatus === "OFFERED" || active.catalog.status === "ARCHIVED" || !!active.catalog.publishedAt || (!!day && day <= israelToday()) ? "live" : "upcoming";
  }
  return { kind, locked: kind === "live" || kind === "sold", lot, activeLot: active };
}
export type SaleState = Awaited<ReturnType<typeof saleState>>;

/** What the consignor is told about the sale: names and dates only. */
export function saleDto(s: SaleState) {
  return {
    kind: s.kind,
    locked: s.locked,
    message: SALE_LOCK_MESSAGE[s.kind] ?? null,
    catalog: s.lot ? { house: s.lot.catalog.auctionHouse.name, number: s.lot.catalog.number, name: s.lot.catalog.name, saleDate: s.lot.catalog.saleDate?.toISOString().slice(0, 10) ?? null, lotNumber: s.lot.lotNumber } : null,
  };
}
export type SaleDto = ReturnType<typeof saleDto>;
