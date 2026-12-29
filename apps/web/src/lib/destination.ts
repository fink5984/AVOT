/**
 * Where a customer's parcel goes: inside Israel or abroad. The country of an address is free text - Hebrew, English or a
 * code, written by a person or arriving from Bidspirit - so it is read leniently. A missing or unreadable country is
 * "unknown": it is never guessed to be abroad (the abroad list must hold only parcels that really leave the country).
 */
export type Destination = "IL" | "ABROAD" | "UNKNOWN";
export const DESTINATIONS = ["ABROAD", "IL"] as const;

const ISRAEL = new Set(["israel", "isr", "il", "ישראל", "מדינת ישראל", "state of israel"]);

const clean = (s: string) =>
  s
    .toLowerCase()
    .replace(/[\u0591-\u05C7"'`״׳.,()]/g, "") // vowel marks, quotes, punctuation
    .replace(/\s+/g, " ")
    .trim();

export function destinationOfCountry(country: string | null | undefined): Destination {
  const c = clean(String(country ?? ""));
  if (!c) return "UNKNOWN";
  if (ISRAEL.has(c)) return "IL";
  // "Israel" as a word of a longer text ("Israel - Jerusalem", "ישראל (ירושלים)")
  if (c.split(" ").some((w) => w === "israel" || w === "ישראל")) return "IL";
  return "ABROAD";
}

/** the destination of a customer: the country of the first address - the one a shipment is written to */
export function destinationOfAddresses(addresses: unknown): { destination: Destination; country: string | null } {
  const first = Array.isArray(addresses) ? (addresses[0] as { country?: unknown } | undefined) : undefined;
  const country = typeof first?.country === "string" && first.country.trim() ? first.country.trim() : null;
  return { destination: destinationOfCountry(country), country };
}
