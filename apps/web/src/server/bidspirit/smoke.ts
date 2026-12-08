import "server-only";
import sharp from "sharp";
import type { PlatformConnection } from "@prisma/client";
import { INTERNAL, OFFICIAL } from "./client";
import { environmentOf, platformFor, recordVerified, writeBlockers, OPERATION_LABEL } from "./connection";
import { executeLot, type Approvals, type ImageRow, type LotState, type LotStore } from "./execute";
import { toHtml } from "./html";
import { toUploadJpeg } from "./images";
import { AVOT_CURRENCY, type LotPayload, type PictureRef } from "./mapper";
import { OPERATIONS, PlatformError, type Operation, type RemoteLot, type SalesPlatform } from "./platform";

/*
 * The controlled trial against a real account (the "live smoke test"). It runs the very code the synchronization runs,
 * on TEST lots it creates itself, and records which operations really worked. Only what passed here is considered
 * verified; the catalog synchronization of a real server is refused until then.
 *
 *  without --write   logs in and reads only
 *  with --write      needs writing switched on in the connection and on the server, the sale id repeated in --confirm,
 *                    and a sale that is not published. It creates two test lots and deletes them at the end; nothing
 *                    that the trial did not create itself is ever deleted.
 */

export interface SmokeOptions {
  connection: PlatformConnection;
  saleId?: string;
  write?: boolean;
  confirm?: string;
  /** required when the platform's answer does not say whether the sale is published */
  assumeUnpublished?: boolean;
  /** first of the two test lot numbers */
  index?: number;
  removeImage?: boolean;
  createSale?: boolean;
  /** an existing platform seller to assign to a test lot (the house's own test account) */
  seller?: string;
  /** open a test seller too (it has to be removed by hand) */
  createSeller?: boolean;
  tags?: boolean;
  say?: (line: string) => void;
}

export interface SmokeStep {
  step: string;
  ok: boolean | null;
  detail: string;
}

export interface SmokeReport {
  environment: string;
  simulated: boolean;
  startedAt: string;
  saleId: string | null;
  steps: SmokeStep[];
  verified: Operation[];
  testLots: { number: number; id: string | null }[];
  /** the structure of the answers (field names and types, never values) */
  shapes: Record<string, string>;
}

/** field names and types only */
export function shapeOf(v: unknown, depth = 0): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? `[${shapeOf(v[0], depth + 1)}]` : "[]";
  if (typeof v === "object") return depth > 3 ? "{…}" : `{${Object.entries(v as object).map(([k, x]) => `${k}:${shapeOf(x, depth + 1)}`).join(",")}}`;
  return typeof v;
}

function memoryState(): { state: LotState; store: LotStore } {
  const state: LotState = { externalId: null, createStartedAt: null, baseline: null, images: [] };
  const rows = new Map<string, ImageRow>();
  let n = 0;
  const live = () => [...rows.values()].filter((r) => r.status !== "RETIRED").map((r) => ({ ...r }));
  const store: LotStore = {
    async save(patch) {
      Object.assign(state, patch);
    },
    async addImage(row) {
      const made = { ...row, id: `i${++n}` };
      rows.set(made.id, made);
      return { ...made };
    },
    async updateImage(id, patch) {
      Object.assign(rows.get(id)!, patch);
      state.images = live();
    },
  };
  return { state, store };
}

/** a numbered test picture; number 2 is stored sideways with an EXIF orientation, to see that it arrives upright */
async function testPicture(label: string, sideways: boolean): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200"><rect width="100%" height="100%" fill="#f1e7d0"/><text x="450" y="520" font-size="320" text-anchor="middle" fill="#3b2a18">${label}</text><text x="450" y="900" font-size="90" text-anchor="middle" fill="#3b2a18">AVOT TEST · UP</text></svg>`;
  const upright = await sharp(Buffer.from(svg)).jpeg().toBuffer();
  if (!sideways) return upright;
  return sharp(await sharp(upright).rotate(270).toBuffer()).withMetadata({ orientation: 6 }).jpeg().toBuffer();
}

const picture = (key: string): PictureRef => ({ key, fingerprint: "1", kind: "photo", storageKey: "", rotation: 0, inventoryItemId: null, label: key });

function testPayload(number: number, title: string, description: string, price: string, pictures: string[]): LotPayload {
  return {
    v: 1,
    lotId: `smoke-${number}`,
    lotNumber: number,
    title,
    fields: { itemIndex: String(number), mainLangName: title, mainLangDesc: toHtml([{ t: description }]), startPrice: price, currency: AVOT_CURRENCY, internalCatalogNumber: `AVOT-TEST-${number}` },
    images: pictures.map(picture),
    members: [],
    tags: [],
  };
}

export async function runSmoke(o: SmokeOptions): Promise<SmokeReport> {
  const say = o.say ?? (() => undefined);
  const simulated = o.connection.mode === "MOCK";
  const report: SmokeReport = { environment: environmentOf(o.connection), simulated, startedAt: new Date().toISOString(), saleId: o.saleId ?? null, steps: [], verified: [], testLots: [], shapes: {} };
  const verified = new Set<Operation>();
  const step = (name: string, ok: boolean | null, detail = "") => {
    report.steps.push({ step: name, ok, detail });
    say(`${ok === null ? "-" : ok ? "✓" : "✗"} ${name}${detail ? `: ${detail}` : ""}`);
  };
  /** one step: a failure is recorded and stops the trial (the next steps depend on it) */
  const attempt = async <T>(name: string, fn: () => Promise<{ value: T; detail?: string; ops?: Operation[] }>): Promise<T> => {
    try {
      const r = await fn();
      r.ops?.forEach((op) => verified.add(op));
      step(name, true, r.detail);
      return r.value;
    } catch (err) {
      step(name, false, err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  const { client, platform } = platformFor(o.connection, {
    writes: !!o.write,
    interactive: true,
    observe: (path, status, body) => {
      report.shapes[`${path} (${status})`] ??= shapeOf(body);
    },
  });

  try {
    // an admin read proves the sign-in; a verified one is reused, so no new code is asked
    await attempt("התחברות", async () => ({ value: await client.internal(INTERNAL.getAll), ops: ["login"] }));
    if (client.hasToken) await attempt("API רשמי: whoami", async () => ({ value: await client.official(OFFICIAL.whoami) }));
    await attempt("רשימת מכירות", async () => {
      const sales = await platform.listSales();
      return { value: sales, detail: `${sales.length} מכירות`, ops: ["listSales"] };
    });

    if (o.createSale) {
      if (!o.write) step("יצירת מכירת ניסיון", null, "דורש --write");
      else {
        await attempt("יצירת מכירת ניסיון", async () => {
          const date = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
          const id = await platform.createSale({ name: "AVOT TEST - למחוק", number: `AT${Date.now() % 100000}`, date, time: "19:00", currency: AVOT_CURRENCY, hidden: true });
          const sale = await platform.getSale(id);
          if (!sale || sale.currency !== AVOT_CURRENCY) throw new Error("המכירה שנוצרה לא נקראה בחזרה כמצופה");
          return { value: id, detail: `מזהה ${id}. יש למחוק אותה ידנית.`, ops: ["createSale"] };
        });
      }
    }

    if (!o.saleId) {
      step("פרטי מכירה, קטלוג וכתיבה", null, "לא ניתן מזהה מכירה (--auction)");
      return report;
    }
    const sale = await attempt("פרטי מכירה", async () => {
      const s = await platform.getSale(o.saleId!);
      if (!s) throw new Error("המכירה לא נמצאה בחשבון");
      return { value: s, detail: `${s.name ?? "ללא שם"} · מטבע ${s.currency ?? "לא ידוע"} · ${s.published === null ? "לא ידוע אם מפורסמת" : s.published ? "מפורסמת" : "לא מפורסמת"}`, ops: ["getSale"] };
    });
    const lots = await attempt("קריאת הקטלוג", async () => {
      const l = await platform.listLots(sale.id);
      return { value: l, detail: `${l.length} פריטים`, ops: ["getCatalog"] };
    });
    // categories are optional: a failure is reported and the trial goes on
    await attempt("קטגוריות", async () => {
      const c = await platform.listCategories(sale.id);
      return { value: c, detail: `${c.length} קטגוריות`, ops: c.length ? ["listCategories"] : [] };
    }).catch(() => undefined);
    if (lots[0]) {
      await attempt("קריאת פריט קיים", async () => {
        const lot = await platform.getLot(sale.id, lots[0]!.id, lots[0]!.itemIndex);
        if (!lot) throw new Error("הפריט לא נקרא לפי המספר שלו");
        return { value: lot, detail: `מספר ${lot.itemIndex}, ${lot.images?.length ?? "?"} תמונות`, ops: ["getLot"] };
      });
    }

    if (!o.write) {
      step("בדיקות כתיבה", null, "הרצה לקריאה בלבד (ללא --write)");
      return report;
    }

    await attempt("אישור לכתיבה", async () => {
      // only the switches: proving the operations is the purpose of this run
      const blockers = writeBlockers(o.connection, []);
      if (blockers.length) throw new Error(blockers.join(". "));
      if (o.confirm !== sale.id) throw new Error(`יש לחזור על מזהה המכירה: --confirm ${sale.id}`);
      if (sale.published === true) throw new Error("המכירה מפורסמת לציבור. הניסוי רץ רק על מכירה לא מפורסמת.");
      if (sale.published === null && !o.assumeUnpublished) throw new Error("לא ניתן לדעת אם המכירה מפורסמת. בדקו בביטספיריט והוסיפו --assume-unpublished");
      return { value: true };
    });

    const index = o.index ?? 9001;
    // a test lot this trial made earlier (an interrupted or failed run) is continued, not duplicated
    const earlier = new Map<number, RemoteLot>();
    await attempt("מספרי הניסוי", async () => {
      const taken = lots.filter((l) => [String(index), String(index + 1)].includes(l.itemIndex));
      const foreign = taken.filter((l) => l.fields.internalCatalogNumber !== `AVOT-TEST-${l.itemIndex}`);
      if (foreign.length) throw new Error(`כבר קיימים פריטים במספרים ${foreign.map((l) => l.itemIndex).join(", ")} שלא נוצרו בניסוי. בחרו --index אחר.`);
      for (const l of taken) earlier.set(Number(l.itemIndex), l);
      return { value: true, detail: taken.length ? `ממשיכים את פריטי הניסוי הקיימים: ${taken.map((l) => l.itemIndex).join(", ")}` : `${index}, ${index + 1} פנויים` };
    });
    /** the memory of an earlier run's lot: its pictures were uploaded in the order of their names */
    const resume = async (number: number, pictures: string[]) => {
      const memory = memoryState();
      const lot = earlier.get(number);
      if (lot) {
        memory.state.externalId = lot.id;
        for (const [position, name] of [...(lot.images ?? [])].sort().slice(0, pictures.length).entries()) {
          memory.state.images.push(await memory.store.addImage({ sourceKey: pictures[position]!, fingerprint: "1", inventoryItemId: null, contentHash: null, position, isMain: position === 0, uploadedFile: null, attachBefore: null, remoteName: name, status: "ATTACHED" }));
        }
      }
      return memory;
    };

    const bytes = new Map<string, Buffer>();
    for (const [i, key] of ["1", "2", "3", "4", "5", "6"].entries()) bytes.set(key, await toUploadJpeg(await testPicture(key, i === 1), 0));

    const run = async (target: SalesPlatform, payload: LotPayload, memory: ReturnType<typeof memoryState>, approvals: Approvals = {}) => {
      let cache: RemoteLot[] | null = null;
      return executeLot({
        platform: target,
        saleId: sale.id,
        payload,
        state: memory.state,
        store: memory.store,
        approvals,
        listLots: async (fresh) => (cache = fresh || !cache ? await target.listLots(sale.id) : cache),
        otherMapped: new Set(),
        render: async (ref) => bytes.get(ref.key)!,
      });
    };
    const done = (r: Awaited<ReturnType<typeof executeLot>>) => {
      if (r.outcome === "conflict") throw new Error(r.conflict.message);
      if (r.outcome === "unverified") throw new Error(`האימות נכשל: ${r.verification.checks.filter((c) => c.result !== "ok").map((c) => `${c.label} (${c.result})`).join(", ")}`);
      return r;
    };

    const a = await resume(index, ["1", "2", "3"]);
    const lotA = testPayload(index, "AVOT TEST - פריט ניסיון (למחוק)", 'שורה ראשונה.\nשורה שנייה עם "מירכאות", מקף־עברי ו-100% תווים & <סוגריים>.', "11", ["1", "2", "3"]);
    const first = await attempt("פריט ניסיון עם 3 תמונות", async () => {
      const r = done(await run(platform, lotA, a));
      report.testLots.push({ number: index, id: r.externalId });
      return { value: r, detail: `מזהה ${r.externalId}; סדר 1,2,3 אומת`, ops: r.action === "CREATE" ? ["createLot", "getLot", "getCatalog", "uploadImage", "attachImage"] : ["getLot", "getCatalog"] };
    });
    step("בדיקה בעין", null, `פתחו בביטספיריט: בפריט ${index} תמונה 2 ישרה (UP למטה) והתיאור בשורות נפרדות; בפריט ${index + 1} המילים "שלושה ספרים" מודגשות`);

    await attempt("שינוי סדר התמונות", async () => {
      done(await run(platform, { ...lotA, images: ["3", "1", "2"].map(picture) }, a));
      return { value: true, detail: "3,1,2 אומת", ops: ["orderImages"] };
    });
    await attempt("עדכון מחיר ותיאור", async () => {
      const changed = { ...lotA, images: ["3", "1", "2"].map(picture), fields: { ...lotA.fields, startPrice: "22", mainLangDesc: toHtml([{ t: "תיאור מעודכן של פריט הניסיון.\nעם שורה שנייה." }]) } };
      const r = done(await run(platform, changed, a));
      if (r.externalId !== first.externalId) throw new Error("נוצר פריט חדש במקום עדכון");
      const same = (await platform.listLots(sale.id)).filter((l) => l.itemIndex === String(index));
      if (same.length !== 1) throw new Error(`${same.length} פריטים עם אותו מספר`);
      return { value: true, detail: "אותו מזהה, בלי כפילות", ops: ["updateLot"] };
    });

    const b = await resume(index + 1, ["1", "2", "3", "4", "5", "6"]);
    const lotB = testPayload(index + 1, "AVOT TEST - לוט משולב (למחוק)", "", "33", ["1", "2", "3", "4", "5", "6"]);
    // line breaks and bold, the way a catalog description is written
    lotB.fields.mainLangDesc = toHtml([{ t: "שלושה ספרים", b: true }, { t: " בלוט אחד.\nספר א, ספר ב, ספר ג." }]);
    await attempt("לוט משולב עם כשל באמצע וחידוש", async () => {
      let attached = 0;
      // the third attach happens on the server and its answer is "lost"
      const flaky: SalesPlatform = Object.assign(Object.create(platform) as SalesPlatform, {
        attachImage: async (lotId: string, file: string) => {
          const names = await platform.attachImage(lotId, file);
          if (++attached === 3) throw new PlatformError("temporary", "כשל מבוקר של הניסוי", { operation: "attachImage", outcomeUnknown: true });
          return names;
        },
      });
      // on a lot an earlier run already filled there is nothing left to interrupt
      if (!earlier.has(index + 1)) {
        await run(flaky, lotB, b).then(
          () => Promise.reject(new Error("הכשל המבוקר לא קרה")),
          (err) => {
            if (!(err instanceof PlatformError)) throw err;
          },
        );
      }
      const r = done(await run(platform, lotB, b));
      report.testLots.push({ number: index + 1, id: r.externalId });
      const lot = await platform.getLot(sale.id, r.externalId, String(index + 1));
      if (lot?.images?.length !== 6) throw new Error(`בפריט ${lot?.images?.length ?? "?"} תמונות במקום 6`);
      return { value: true, detail: "6 תמונות, בלי כפילות", ops: earlier.has(index + 1) ? [] : ["createLot", "uploadImage", "attachImage"] };
    });

    // what happens to a lot that left the catalog in AVOT
    await attempt("הסתרת פריט ניסיון והחזרתו", async () => {
      const read = async () => (await platform.getLot(sale.id, first.externalId, String(index)))!;
      await platform.saveLot(sale.id, { isHidden: "true" }, await read());
      if (String((await read()).fields.isHidden) !== "true") throw new Error("הפריט לא נקרא בחזרה כמוסתר");
      await platform.saveLot(sale.id, { isHidden: "false" }, await read());
      if (String((await read()).fields.isHidden) !== "false") throw new Error("הפריט לא חזר להיות גלוי");
      return { value: true, detail: "הוסתר, נקרא והוחזר", ops: ["hideLot"] };
    });

    if (o.createSeller) {
      await attempt("פתיחת מוכר ניסיון", async () => {
        const id = await platform.createSeller(sale.id, { firstName: "ניסיון", lastName: `אבות ${Date.now() % 100000}`, email: "", phone: "", notes: "", vatRule: "EXEMPTED_FROM_VAT" });
        return { value: id, detail: `מזהה ${id}. יש למחוק אותו ידנית.`, ops: ["listSellers", "createSeller"] };
      });
    }
    if (o.seller) {
      await attempt("שיוך מוכר לפריט ניסיון", async () => {
        if (!(await platform.listSellers(sale.id)).some((s) => s.id === o.seller)) throw new Error(`אין מוכר שמספרו ${o.seller}`);
        await platform.setSeller(first.externalId, o.seller!);
        const lot = await platform.getLot(sale.id, first.externalId, String(index));
        if (String(lot?.fields.sellerId ?? "") !== o.seller) throw new Error("המוכר לא נקרא בחזרה על הפריט");
        return { value: true, detail: `מוכר ${o.seller}`, ops: ["listSellers", "setSeller"] };
      });
    }
    if (o.removeImage) {
      await attempt("מחיקת תמונה שהניסוי העלה", async () => {
        const smaller = { ...lotB, images: ["1", "2", "3", "4", "5"].map(picture) };
        done(await run(platform, smaller, b, { removeImages: true }));
        return { value: true, ops: ["removeImage"] };
      });
    }
    if (o.tags) {
      await attempt("תגיות", async () => {
        await platform.setTags(sale.id, first.externalId, ["avot-test"]);
        const lot = await platform.getLot(sale.id, first.externalId, String(index));
        const back = String(lot?.fields.tags ?? "");
        return { value: true, detail: back.includes("avot-test") ? "נקראו בחזרה" : "נשלחו; לא ניתן לאמת בקריאה", ops: back.includes("avot-test") ? ["setTags"] : [] };
      });
    }
    // what happens to a book that was combined or moved on: and the trial cleans up after itself
    await attempt("מחיקת פריטי הניסוי", async () => {
      const second = report.testLots.find((t) => t.number === index + 1)!.id!;
      await platform.deleteLot(sale.id, first.externalId);
      const left = await platform.listLots(sale.id);
      if (left.some((l) => l.id === first.externalId)) throw new Error("הפריט שנמחק עדיין מופיע");
      // deleting one item must not renumber the others
      if (left.find((l) => l.id === second)?.itemIndex !== String(index + 1)) throw new Error("המחיקה שינתה את המספר של הפריט השני");
      await platform.deleteLot(sale.id, second);
      if ((await platform.listLots(sale.id)).some((l) => l.id === second)) throw new Error("הפריט השני עדיין מופיע");
      return { value: true, detail: `${index} ו-${index + 1} נמחקו; מספרים אחרים לא השתנו`, ops: ["deleteLot"] };
    });
    return report;
  } catch {
    return report;
  } finally {
    report.verified = [...verified];
    // the simulator proves nothing about the real server
    if (!simulated) await recordVerified(o.connection.id, report.verified);
  }
}

export function reportMarkdown(r: SmokeReport): string {
  const mark = (ok: boolean | null) => (ok === null ? "—" : ok ? "עבר" : "נכשל");
  const failed = r.steps.some((s) => s.ok === false);
  const not = OPERATIONS.filter((op) => !r.verified.includes(op));
  return [
    `# ניסוי חי · ${r.environment}`,
    "",
    r.simulated ? "**הרצה מול הסימולטור: אינה מהווה אימות של ביטספיריט.**" : "",
    `תחילה: ${r.startedAt} · מכירה: ${r.saleId ?? "—"} · תוצאה: ${failed ? "נכשל" : "עבר"}`,
    "",
    "| שלב | תוצאה | פרטים |",
    "|---|---|---|",
    ...r.steps.map((s) => `| ${s.step} | ${mark(s.ok)} | ${s.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`),
    "",
    `## ${r.simulated ? "פעולות שעבדו בסימולטור" : "פעולות שאומתו מול ה-API האמיתי"}`,
    r.verified.length ? r.verified.map((op) => `- ${OPERATION_LABEL[op]}`).join("\n") : "- אין",
    "",
    "## פעולות שלא אומתו בהרצה הזו",
    not.map((op) => `- ${OPERATION_LABEL[op]}`).join("\n"),
    "",
    "## פריטי ניסיון שנוצרו (למחיקה ידנית)",
    r.testLots.length ? r.testLots.map((l) => `- מספר ${l.number}, מזהה ${l.id}`).join("\n") : "- אין",
    "",
    "## מבנה התשובות שהתקבלו (שמות שדות בלבד)",
    "```",
    ...Object.entries(r.shapes).map(([k, v]) => `${k}\n  ${v}`),
    "```",
    "",
  ].join("\n");
}
