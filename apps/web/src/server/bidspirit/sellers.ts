import "server-only";
import { z } from "zod";
import type { PlatformConnection } from "@prisma/client";
import { db } from "../db";
import { AppError, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { canUser } from "../auth/permissions";
import { canSeeHouse } from "../auth/houses";
import type { UserPrincipal } from "../auth/principal";
import { connectionOfHouse, environmentOf, isVerified, platformFor, writeBlockers } from "./connection";
import { PlatformError, VAT_RULES, type SalesPlatform } from "./platform";
import { onPlatform } from "./sales";

/*
 * Which Bidspirit seller a consignor is. A person always chooses - from the house's own sellers list, or by opening a
 * new seller - because the seller is who gets paid. Nothing is matched by name, phone or e-mail.
 */

async function consignorOrThrow(user: UserPrincipal, consignorId: string) {
  const c = await db.consignor.findFirst({ where: { id: consignorId, organizationId: user.organizationId } });
  if (!c) throw notFound("המפקיד");
  return c;
}

const usable = (c: PlatformConnection | null): c is PlatformConnection => !!c && (c.mode === "MOCK" || !!c.baseUrl);

/** The consignor's seller in every connected house the user may work with. Empty for whoever may not synchronize. */
export async function consignorSellers(user: UserPrincipal, consignorId: string) {
  const consignor = await consignorOrThrow(user, consignorId);
  const base = { consignor: { id: consignor.id, name: consignor.name, phone: consignor.phone, email: consignor.email, notes: consignor.notes } };
  if (!canUser(user, "bidspirit.sync")) return { ...base, houses: [] };
  const houses = await db.auctionHouse.findMany({ where: { organizationId: user.organizationId }, orderBy: { name: "asc" } });
  const links = await db.consignorSeller.findMany({ where: { consignorId } });
  const out = [];
  for (const house of houses.filter((h) => canSeeHouse(user, h.id))) {
    const connection = await connectionOfHouse(house.id);
    if (!usable(connection)) continue;
    const link = links.find((l) => l.environment === environmentOf(connection));
    out.push({
      houseId: house.id,
      houseName: house.name,
      link: link ? { sellerId: link.externalSellerId, name: link.name, createdHere: link.createdHere } : null,
      createBlockers: writeBlockers(connection, ["createSeller"]),
      /** false = nothing is synchronized yet: assigning a seller was not proven on the real server */
      sends: isVerified(connection, "setSeller"),
    });
  }
  return { ...base, houses: out };
}
export type ConsignorSellers = Awaited<ReturnType<typeof consignorSellers>>;

async function connected(user: UserPrincipal, houseId: string) {
  if (!canUser(user, "bidspirit.sync")) throw forbidden();
  const house = await db.auctionHouse.findFirst({ where: { id: houseId, organizationId: user.organizationId } });
  if (!house || !canSeeHouse(user, house.id)) throw notFound("בית המכירות");
  const connection = await connectionOfHouse(house.id);
  if (!usable(connection)) throw new AppError("CONFLICT", "לא הוגדר חיבור לביטספיריט לבית המכירות הזה");
  return connection;
}

/** the platform lists sellers in the context of a sale: any one, the newest */
async function someSale(platform: SalesPlatform): Promise<string> {
  const sales = await platform.listSales();
  const newest = sales.sort((a, b) => Number(b.id) - Number(a.id))[0];
  if (!newest) throw new AppError("CONFLICT", "בחשבון ביטספיריט אין עדיין אף מכירה, ולכן אי אפשר לקרוא את רשימת המוכרים");
  return newest.id;
}

export async function houseSellers(user: UserPrincipal, houseId: string) {
  const connection = await connected(user, houseId);
  const { platform } = platformFor(connection, { writes: false });
  const sellers = await onPlatform(connection.id, async () => platform.listSellers(await someSale(platform)));
  return sellers.sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`, "he"));
}

async function remember(user: UserPrincipal, consignorId: string, connection: PlatformConnection, sellerId: string, name: string, createdHere: boolean) {
  const environment = environmentOf(connection);
  const data = { externalSellerId: sellerId, name, createdHere, linkedById: user.userId, linkedAt: new Date() };
  await db.consignorSeller.upsert({ where: { consignorId_environment: { consignorId, environment } }, create: { organizationId: user.organizationId, consignorId, environment, ...data }, update: data });
  await audit(user, { action: createdHere ? "bidspirit.seller_created" : "bidspirit.seller_linked", entityType: "consignor", entityId: consignorId, data: { sellerId, environment } });
}

/** For the consignors list: who is linked, in the connected houses. Null = nothing to show to this person. */
export async function sellerLinks(user: UserPrincipal, consignorIds: string[]) {
  if (!canUser(user, "bidspirit.sync")) return null;
  const houses = await db.auctionHouse.findMany({ where: { organizationId: user.organizationId } });
  const connected: { environment: string; houseId: string; house: string }[] = [];
  for (const house of houses.filter((h) => canSeeHouse(user, h.id))) {
    const connection = await connectionOfHouse(house.id);
    if (usable(connection)) connected.push({ environment: environmentOf(connection), houseId: house.id, house: house.name });
  }
  if (!connected.length) return null;
  const rows = await db.consignorSeller.findMany({ where: { consignorId: { in: consignorIds }, environment: { in: connected.map((c) => c.environment) } } });
  return Object.fromEntries(
    consignorIds.map((id) => {
      const mine = rows.filter((r) => r.consignorId === id);
      // with one connected house there is nothing to name
      const label = (house: string) => (connected.length > 1 ? house : null);
      const linked = connected.flatMap((c) => {
        const row = mine.find((r) => r.environment === c.environment);
        return row ? [{ houseId: c.houseId, house: label(c.house), name: row.name }] : [];
      });
      const without = connected.filter((c) => !mine.some((r) => r.environment === c.environment));
      return [id, { linked, missing: without.length > 0, missingIn: without.flatMap((c) => label(c.house) ?? []) }];
    }),
  );
}
export type SellerLinks = Awaited<ReturnType<typeof sellerLinks>>;

export const sellerActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("link"), houseId: z.string().uuid(), sellerId: z.string().trim().min(1).max(40) }),
  z.object({
    action: z.literal("create"),
    houseId: z.string().uuid(),
    firstName: z.string().trim().min(1, "יש להזין שם פרטי").max(60),
    lastName: z.string().trim().min(1, "יש להזין שם משפחה").max(60),
    phone: z.string().trim().max(40).default(""),
    email: z.union([z.string().trim().email("כתובת הדוא״ל אינה תקינה"), z.literal("")]).default(""),
    notes: z.string().trim().max(5000).default(""),
    vatRule: z.enum(VAT_RULES, { message: "יש לבחור את דין המע״מ" }),
  }),
  z.object({ action: z.literal("unlink"), houseId: z.string().uuid() }),
]);

export async function sellerAction(user: UserPrincipal, consignorId: string, input: z.infer<typeof sellerActionSchema>) {
  await consignorOrThrow(user, consignorId);
  const connection = await connected(user, input.houseId);
  const environment = environmentOf(connection);
  if (input.action === "unlink") {
    await db.consignorSeller.deleteMany({ where: { consignorId, environment } });
    await audit(user, { action: "bidspirit.seller_unlinked", entityType: "consignor", entityId: consignorId, data: { environment } });
    return;
  }
  if (input.action === "link") {
    const { platform } = platformFor(connection, { writes: false });
    const seller = await onPlatform(connection.id, async () => (await platform.listSellers(await someSale(platform))).find((s) => s.id === input.sellerId));
    if (!seller) throw new AppError("NOT_FOUND", "המוכר לא נמצא ברשימת המוכרים בביטספיריט");
    return remember(user, consignorId, connection, seller.id, `${seller.firstName} ${seller.lastName}`.trim(), false);
  }
  if (await db.consignorSeller.findUnique({ where: { consignorId_environment: { consignorId, environment } } })) throw new AppError("CONFLICT", "המפקיד כבר משויך למוכר. יש לנתק לפני פתיחת מוכר חדש.");
  const blockers = writeBlockers(connection, ["createSeller"]);
  if (blockers.length) throw new AppError("CONFLICT", `אי אפשר לפתוח מוכר כרגע: ${blockers.join(". ")}`);
  const { platform } = platformFor(connection, { writes: true });
  const { action: _action, houseId: _house, ...seller } = input;
  const id = await onPlatform(connection.id, async () => {
    try {
      return await platform.createSeller(await someSale(platform), seller);
    } catch (err) {
      if (err instanceof PlatformError && err.opts.outcomeUnknown) throw new AppError("CONFLICT", "לא ידוע אם המוכר נפתח. בדקו ברשימת המוכרים לפני ניסיון נוסף.");
      throw err;
    }
  });
  await remember(user, consignorId, connection, id, `${seller.firstName} ${seller.lastName}`, true);
}
