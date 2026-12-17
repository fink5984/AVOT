/**
 * Price suggestions for every active lot of a catalog. Reads the database; WITHOUT --import writes only to files.
 *
 *   npx dotenv -e .env.local -- tsx scripts/price-suggest-catalog.ts --catalog 9 --out ../../price-suggestions/catalog9
 *   npx dotenv -e .env.local -- tsx scripts/price-suggest-catalog.ts --import ../../price-suggestions/catalog9
 *
 * Re-running continues: a lot with a saved result is skipped. --approved: only approved lots (run tsx with
 * --conditions=react-server). --limit n, --concurrency 1-4, --curl (this PC's internet
 * filter breaks Node's certificate check for Bidspirit).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import { fetchSearch, politeSearch, searchUrl, suggestPrice, type Llm, type Search } from "../src/server/pricing/core";
import { pricingTextOfLot } from "../src/server/pricing/lot-text";
import { isLotTextApproved } from "../src/server/services/lot-approval-state";

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i < 0 ? undefined : argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "true";
};
const db = new PrismaClient();
const MODEL = process.env.BOOK_AI_GEMINI_MODEL ?? "gemini-3-flash-preview";

const curlSearch: Search = async (query, limit) => {
  const { stdout } = await promisify(execFile)("curl.exe", ["-sS", "--ssl-no-revoke", "--retry", "3", "--retry-all-errors", "--retry-delay", "3", "--max-time", "40", "-H", "accept: application/json", searchUrl(query, limit)], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout);
};

function meteredGemini() {
  const usage = { input: 0, output: 0 };
  const llm: Llm = async <T>(a: Parameters<Llm>[0]): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": process.env.GEMINI_API_KEY!, "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: a.instructions }] },
          contents: [{ role: "user", parts: [{ text: a.userText }] }],
          generationConfig: { temperature: 0, responseMimeType: "application/json", responseJsonSchema: a.schema, maxOutputTokens: a.maxOutputTokens, thinkingConfig: { thinkingLevel: "low" } },
        }),
        signal: AbortSignal.timeout(180_000),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        await new Promise((r) => setTimeout(r, 15_000 * (attempt + 1)));
        continue;
      }
      const j: any = await res.json();
      if (!res.ok) throw new Error(`gemini ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
      usage.input += j.usageMetadata?.promptTokenCount ?? 0;
      usage.output += (j.usageMetadata?.candidatesTokenCount ?? 0) + (j.usageMetadata?.thoughtsTokenCount ?? 0);
      return JSON.parse((j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("")) as T;
    }
  };
  // USD per million tokens: src/server/ai/pricing.ts
  return { llm, cost: () => (usage.input * 0.5 + usage.output * 3) / 1e6 };
}

async function run() {
  const number = flag("catalog");
  const outDir = path.resolve(flag("out") ?? "price-suggestions");
  if (!number || !process.env.GEMINI_API_KEY) throw new Error("--catalog and GEMINI_API_KEY are required");
  mkdirSync(outDir, { recursive: true });
  const catalogs = await db.catalog.findMany({ where: { number }, select: { id: true } });
  if (catalogs.length !== 1) throw new Error(`catalog ${number}: ${catalogs.length} found`);
  const lots = await db.lot.findMany({ where: { catalogId: catalogs[0]!.id, assignmentStatus: "ACTIVE", mergedIntoLotId: null }, orderBy: { lotNumber: "asc" }, select: { id: true, lotNumber: true, title: true, description: true, headlineEn: true, descriptionEn: true, compositionVersion: true, textFormat: true, textApprovedHash: true, members: { where: { removedAt: null }, select: { item: { select: { reviewStatus: true } } } } } });
  // --approved: a single book whose details were approved, or a combined lot whose own text approval still holds
  const wanted = flag("approved") ? lots.filter((l) => (l.members.length > 1 ? isLotTextApproved(l) : l.members[0]?.item.reviewStatus === "APPROVED")) : lots;
  const todo = wanted.filter((l) => !existsSync(path.join(outDir, `${l.id}.json`))).slice(0, Number(flag("limit") ?? 10_000));
  console.log(`${lots.length} lots, ${wanted.length} wanted, ${todo.length} to price`);
  const search = politeSearch(flag("curl") ? curlSearch : fetchSearch);
  let next = 0;
  let done = 0;
  let total = 0;
  const worker = async () => {
    while (next < todo.length) {
      const lot = todo[next++]!;
      const meter = meteredGemini();
      try {
        const source = await pricingTextOfLot(db, lot.id);
        const result = await suggestPrice(source.text, { llm: meter.llm, search });
        total += meter.cost();
        result.source = { headline: source.text.headline, description: source.text.description, books: source.books };
        writeFileSync(path.join(outDir, `${lot.id}.json`), JSON.stringify({ lotId: lot.id, lotNumber: lot.lotNumber, textHash: source.textHash, title: source.text.headline, model: MODEL, costUsd: meter.cost(), at: new Date().toISOString(), result }));
        console.log(`${++done}/${todo.length} lot ${lot.lotNumber}: $${result.openingUsd} ${result.confidence}, ${result.findings.length} sales, total cost $${total.toFixed(2)}`);
      } catch (e) {
        total += meter.cost();
        console.log(`${++done}/${todo.length} lot ${lot.lotNumber}: FAILED ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, Number(flag("concurrency") ?? 3)) }, worker));
  console.log("done");
}

/** Saved results -> LotPriceSuggestion rows. A lot's starting price is never touched. */
async function load(dir: string) {
  let n = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const r = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    const lot = await db.lot.findUnique({ where: { id: r.lotId }, select: { id: true, organizationId: true } });
    if (!lot || (await db.lotPriceSuggestion.count({ where: { lotId: lot.id, createdAt: new Date(r.at) } }))) continue;
    await db.lotPriceSuggestion.create({ data: { organizationId: lot.organizationId, lotId: lot.id, status: "DONE", textHash: r.textHash, openingUsd: r.result.openingUsd, confidence: r.result.confidence, result: r.result, model: r.model, costUsd: r.costUsd, createdAt: new Date(r.at), finishedAt: new Date(r.at) } });
    n++;
  }
  console.log(`imported ${n}`);
  let sourced = 0;
  for (const row of await db.lotPriceSuggestion.findMany({ where: { status: "DONE" }, select: { id: true, lotId: true, textHash: true, result: true } })) {
    const result = row.result as any;
    if (!result || result.source) continue;
    const now = await pricingTextOfLot(db, row.lotId);
    if (now.textHash !== row.textHash) continue;
    result.source = { headline: now.text.headline, description: now.text.description, books: now.books };
    await db.lotPriceSuggestion.update({ where: { id: row.id }, data: { result } });
    sourced++;
  }
  console.log(`text kept for ${sourced}`);
}

(flag("import") ? load(path.resolve(flag("import")!)) : run())
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
