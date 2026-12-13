import "server-only";
import { parseShare, sameRate, sharesAreWhole } from "@/lib/commission";

/*
 * Pure: how one lot is settled, from the rates of its books and what was agreed for the lot. No average is ever
 * taken and no book is assumed to be worth the same as another: when the rates differ, a person has to decide.
 */

export interface MemberRate {
  itemId: string;
  rate: string | null;
}
export interface LotConfig {
  method: "LOT_RATE" | "SPLIT";
  rate: string | null;
  shares: Record<string, string> | null;
  compositionVersion: number;
}

export type LotTerms =
  | { ok: true; mode: "RATE"; rate: string; from: "ITEM" | "UNIFORM" | "LOT" }
  | { ok: true; mode: "SPLIT"; parts: { itemId: string; share: string; rate: string }[] }
  | { ok: false; problem: "MISSING" | "NO_METHOD" | "BAD_SPLIT"; message: string };

export function resolveLotTerms(members: MemberRate[], config: LotConfig | null, compositionVersion: number): LotTerms {
  const missing = { ok: false as const, problem: "MISSING" as const, message: "חסרה עמלת מוכר" };
  if (members.length <= 1) return members[0]?.rate ? { ok: true, mode: "RATE", rate: members[0].rate, from: "ITEM" } : missing;
  // an agreement about another set of books says nothing about this one
  const c = config && config.compositionVersion === compositionVersion ? config : null;
  if (c?.method === "LOT_RATE" && c.rate !== null) return { ok: true, mode: "RATE", rate: c.rate, from: "LOT" };
  if (c?.method === "SPLIT") {
    const shares = c.shares ?? {};
    const bad = { ok: false as const, problem: "BAD_SPLIT" as const, message: "חלוקת מחיר המכירה בלוט המשולב אינה שלמה (כל ספר, וסך הכול 100%)" };
    if (Object.keys(shares).length !== members.length || members.some((m) => !shares[m.itemId])) return bad;
    let parsed: string[];
    try {
      parsed = members.map((m) => parseShare(shares[m.itemId]));
    } catch {
      return bad;
    }
    if (!sharesAreWhole(parsed)) return bad;
    if (members.some((m) => m.rate === null)) return missing;
    return { ok: true, mode: "SPLIT", parts: members.map((m, i) => ({ itemId: m.itemId, share: parsed[i]!, rate: m.rate! })) };
  }
  if (members.some((m) => m.rate === null)) return missing;
  if (members.every((m) => sameRate(m.rate, members[0]!.rate))) return { ok: true, mode: "RATE", rate: members[0]!.rate!, from: "UNIFORM" };
  return { ok: false, problem: "NO_METHOD", message: "לספרי הלוט המשולב עמלות שונות, ולא נקבעה שיטת התחשבנות" };
}
