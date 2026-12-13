/**
 * The money rules of consignor settlements. THE ONE PLACE these formulas live: the server computes with them, the
 * screens only show what the server computed (and the small worked example next to a rate field).
 *
 *   seller commission = the share of the hammer price the auction house KEEPS
 *     sellerCommissionAmount = hammerPrice × sellerCommissionRate / 100      (rounded to the cent, half up)
 *     consignorNetAmount     = hammerPrice − sellerCommissionAmount           (exact, so the two always add up)
 *
 * The buyer premium is charged to the buyer on top of the hammer price and never enters the consignor's amount.
 * Money is a string with two decimals, computed in whole cents (BigInt). No floats.
 */
import { addMoney, subMoney } from "./money";

/** "25", "12.5", "0" … → basis points of a percent (25% = 2500). null / "" = no rate. 0 is a rate. */
export function parseRate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/[\s%]/g, "");
  if (s === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s) || Number(s) > 100) throw new Error("עמלת מוכר היא אחוז בין 0 ל-100, עד שתי ספרות אחרי הנקודה");
  return formatRateValue(rateUnits(s));
}

const units = (v: string, decimals: number) => {
  const [w, f = ""] = v.split(".");
  return BigInt(w!) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0").slice(0, decimals));
};
const fromUnits = (v: bigint, decimals: number) => {
  const d = 10n ** BigInt(decimals);
  return `${v / d}.${String(v % d).padStart(decimals, "0")}`;
};
const rateUnits = (r: string) => units(r, 2); // hundredths of a percent
/** the canonical text of a rate: "25", "12.5", "33.33" */
const formatRateValue = (u: bigint) => fromUnits(u, 2).replace(/\.?0+$/, "");

export const formatRate = (r: string | null | undefined, fallback = "טרם הוגדרה") => (r === null || r === undefined ? fallback : `${formatRateValue(rateUnits(r))}%`);
export const sameRate = (a: string | null, b: string | null) => (a === null || b === null ? a === b : rateUnits(a) === rateUnits(b));

export interface Split {
  commission: string;
  net: string;
}

/** The division of one amount between the auction house and the consignor. */
export function splitHammer(hammer: string, rate: string): Split {
  const cents = units(hammer, 2);
  // cents × (percent × 100) / 10000, half up
  const commission = (cents * rateUnits(rate) + 5000n) / 10000n;
  const c = fromUnits(commission, 2);
  return { commission: c, net: subMoney(hammer, c) };
}

/** Buyer side, for information: what the buyer pays, and everything the house takes from both sides. */
export function buyerSide(hammer: string, sellerRate: string, buyerPremium: string | null) {
  const { commission, net } = splitHammer(hammer, sellerRate);
  return {
    buyerPays: addMoney(hammer, buyerPremium),
    consignorNet: net,
    sellerCommission: commission,
    houseTotal: addMoney(commission, buyerPremium),
  };
}

const SHARE_DECIMALS = 4;
export const FULL_SHARE = 100n * 10n ** BigInt(SHARE_DECIMALS);

/** a division percentage ("33.3333"): more than 0, at most 100 */
export function parseShare(raw: unknown): string {
  const s = String(raw ?? "").replace(/[\s%]/g, "");
  if (!/^\d{1,3}(\.\d{1,4})?$/.test(s) || Number(s) > 100 || Number(s) <= 0) throw new Error("אחוז חלוקה חייב להיות גדול מאפס ועד 100, עד ארבע ספרות אחרי הנקודה");
  return fromUnits(units(s, SHARE_DECIMALS), SHARE_DECIMALS);
}
export const sharesAreWhole = (shares: string[]) => shares.reduce((a, s) => a + units(s, SHARE_DECIMALS), 0n) === FULL_SHARE;

/**
 * The hammer price divided by the agreed percentages so that the parts add up to it EXACTLY: every part is rounded
 * down to the cent and the cents left over go to the largest remainders (earlier first on a tie).
 */
export function divideHammer(hammer: string, shares: string[]): string[] {
  if (!sharesAreWhole(shares)) throw new Error("סך אחוזי החלוקה חייב להיות 100 בדיוק");
  const total = units(hammer, 2);
  const parts = shares.map((s, i) => {
    const exact = total * units(s, SHARE_DECIMALS);
    return { i, cents: exact / FULL_SHARE, rest: exact % FULL_SHARE };
  });
  let left = total - parts.reduce((a, p) => a + p.cents, 0n);
  for (const p of [...parts].sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1))) {
    if (left <= 0n) break;
    p.cents += 1n;
    left -= 1n;
  }
  return parts.map((p) => fromUnits(p.cents, 2));
}

export const EXPLAIN_RATE = "לדוגמה, בעמלת מוכר של 25%, בית המכירות מקבל 25% ממחיר הפטיש והמפקיד מקבל 75%.";
