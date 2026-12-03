/**
 * Completes the AI 2.0 data of books that were analysed before it existed - only what is missing, never a full
 * re-analysis, never a change to a title, description, price, approval or a gallery a person edited
 * (src/server/services/ai-backfill.ts). WITHOUT --apply nothing is written and nothing is sent to a provider.
 *
 *   npm run ai:backfill -w apps/web -- [options]
 *
 *   --apply                 do it (default: dry run, a report only)
 *   --org <id>              required when there is more than one organization
 *   --limit <n>             at most n books
 *   --ids <a,b,c>           inventory numbers or ids
 *   --status approved|pending|all        (default all)
 *   --capabilities categories,valuation,gallery,crops,design,finalize    (default: all but finalize)
 *   --concurrency <1-4>     books at once (default 1)
 *   --max-cost <usd>        stop before spending more (default 5)
 *   --max-calls <n>         stop after n provider calls (default 200)
 *   --resume <file>         continue from a checkpoint written by an earlier run
 *   --out <dir>             report folder (default ./backfill-reports/<time>)
 *
 * Provider calls go through the same quota as the live system (category "backfill": a share of the limits, and it
 * waits while users' work is queued). It uses DATABASE_URL and the storage of .env.local - point it at the database you
 * mean to change. Ctrl+C finishes the books in progress and stops.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "../src/server/db";
import { backfillItem, CAPABILITIES, LimitReached, planItem, selectItems, type Capability, type ItemPlan, type Meter } from "../src/server/services/ai-backfill";
import { closeRenderer } from "../src/server/design/render";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "true") : undefined;
};
const num = (name: string, fallback: number | null) => {
  const v = flag(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name}: a positive number`);
  return n;
};

interface Checkpoint {
  done: Record<string, Capability[]>;
  failed: Record<string, { inventoryNumber: string; errors: string[] }>;
}

async function orgId(): Promise<string> {
  const given = flag("org");
  if (given) return given;
  const orgs = await db.organization.findMany({ select: { id: true, name: true } });
  if (orgs.length !== 1) throw new Error(`pass --org <id>; organizations: ${orgs.map((o) => `${o.id} (${o.name})`).join(", ")}`);
  return orgs[0]!.id;
}

let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
  console.log("\nstopping after the books in progress…");
});

async function main() {
  const apply = argv.includes("--apply");
  const capabilities = (flag("capabilities")?.split(",").map((s) => s.trim()) ?? CAPABILITIES.filter((c) => c !== "finalize")) as Capability[];
  const unknown = capabilities.filter((c) => !CAPABILITIES.includes(c));
  if (unknown.length) throw new Error(`unknown capabilities: ${unknown.join(", ")} (one of ${CAPABILITIES.join(", ")})`);
  const status = (flag("status") ?? "all") as "approved" | "pending" | "all";
  if (!["approved", "pending", "all"].includes(status)) throw new Error("--status approved|pending|all");
  const limits = { maxCostUsd: num("max-cost", 5), maxCalls: num("max-calls", 200) };
  const concurrency = Math.min(4, num("concurrency", 1)!);
  const org = await orgId();
  const out = flag("out") ?? path.resolve(process.cwd(), "backfill-reports", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
  mkdirSync(out, { recursive: true });
  const checkpointFile = flag("resume") ?? path.join(out, "checkpoint.json");
  const checkpoint: Checkpoint = flag("resume") && existsSync(checkpointFile) ? (JSON.parse(readFileSync(checkpointFile, "utf8")) as Checkpoint) : { done: {}, failed: {} };

  const ids = await selectItems(org, { ids: flag("ids")?.split(",").map((s) => s.trim()), status, limit: num("limit", null) ?? undefined });
  console.log(`${apply ? "APPLY" : "DRY RUN (nothing is written, nothing is sent)"}: ${ids.length} analysed books, capabilities: ${capabilities.join(", ")}`);
  console.log(`report: ${out}`);

  const meter: Meter = { costUsd: 0, calls: 0 };
  const plans: ItemPlan[] = [];
  const results: { inventoryNumber: string; results: { capability: Capability; ok: boolean; error?: string }[] }[] = [];
  let next = 0;
  let limitMessage: string | null = null;
  const worker = async () => {
    while (!stopping && !limitMessage) {
      const itemId = ids[next++];
      if (!itemId) return;
      const plan = await planItem(org, itemId, capabilities);
      const already = new Set(checkpoint.done[itemId] ?? []);
      plan.capabilities = plan.capabilities.filter((c) => !already.has(c.capability));
      plans.push(plan);
      const todo = plan.capabilities.filter((c) => c.method !== "none");
      console.log(`${plan.inventoryNumber} ${plan.approved ? "(approved)" : ""}: ${todo.length ? todo.map((c) => `${c.capability}[${c.method}]`).join(" ") : "nothing missing"}`);
      if (!apply || !todo.length) continue;
      try {
        const r = await backfillItem(org, plan, meter, limits);
        results.push({ inventoryNumber: plan.inventoryNumber, results: r });
        checkpoint.done[itemId] = [...already, ...r.filter((x) => x.ok).map((x) => x.capability)];
        const errors = r.filter((x) => !x.ok).map((x) => `${x.capability}: ${x.error}`);
        if (errors.length) {
          checkpoint.failed[itemId] = { inventoryNumber: plan.inventoryNumber, errors };
          for (const e of errors) console.log(`  FAILED ${e}`);
        } else delete checkpoint.failed[itemId];
      } catch (err) {
        if (err instanceof LimitReached) limitMessage = err.message;
        else {
          checkpoint.failed[itemId] = { inventoryNumber: plan.inventoryNumber, errors: [err instanceof Error ? err.message : String(err)] };
          console.log(`  FAILED ${checkpoint.failed[itemId]!.errors[0]}`);
        }
      }
      writeFileSync(checkpointFile, JSON.stringify(checkpoint, null, 2));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  const summary = Object.fromEntries(
    capabilities.map((c) => {
      const all = plans.flatMap((p) => p.capabilities.filter((x) => x.capability === c));
      const count = (f: (x: (typeof all)[number]) => boolean) => all.filter(f).length;
      return [c, { derived: count((x) => x.method === "derived"), ai: count((x) => x.method === "ai"), present: count((x) => x.state === "present"), stale: count((x) => x.state === "stale"), manual: count((x) => x.state === "manual"), impossible: count((x) => x.state === "impossible"), notNeeded: count((x) => x.state === "not_needed") }];
    }),
  );
  const report = { apply, at: new Date().toISOString(), organizationId: org, books: plans.length, capabilities, limits, spentUsd: Number(meter.costUsd.toFixed(4)), providerCalls: meter.calls, stoppedBy: limitMessage ?? (stopping ? "interrupted" : null), summary, plans, results, failed: checkpoint.failed };
  writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
  const failedRows = Object.entries(checkpoint.failed).map(([id, f]) => `${f.inventoryNumber},${id},"${f.errors.join(" | ").replace(/"/g, '""')}"`);
  writeFileSync(path.join(out, "failed.csv"), "﻿" + ["inventory_number,item_id,errors", ...failedRows].join("\r\n"));
  console.table(summary);
  console.log(`books: ${plans.length} | provider calls: ${meter.calls} | cost (as reported): $${meter.costUsd.toFixed(4)} | failed: ${failedRows.length}${limitMessage ? ` | stopped: ${limitMessage}` : ""}`);
  if (limitMessage || stopping) console.log(`continue with: --resume "${checkpointFile}"`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeRenderer();
    await db.$disconnect();
  });
