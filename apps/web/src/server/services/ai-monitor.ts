import "server-only";
import { db } from "../db";
import { laneLimits } from "../jobs/worker";
import { LANE_TYPES, LANES } from "../jobs/lanes";
import { rendererStats } from "../design/render";
import { utc } from "../jobs/queue";

/* Operational numbers for administrators: the queue, provider calls and costs, research and renderer state. No keys, no request content. */

export async function getAiMonitor(organizationId: string, hours = 24) {
  const since = new Date(Date.now() - hours * 3600_000);
  const [limits, jobs, waiting, failed, calls, errors, retries, stages, spentToday, cooldowns, research, designs] = await Promise.all([
    laneLimits(),
    db.job.groupBy({ by: ["type", "status"], where: { organizationId, status: { in: ["QUEUED", "RUNNING"] } }, _count: { _all: true } }),
    db.$queryRaw<{ type: string; waits: number; avg: number | null; max: number | null }[]>`
      SELECT type::text, count(*)::int AS waits, avg(EXTRACT(EPOCH FROM ("startedAt" - "createdAt")))::float8 AS avg, max(EXTRACT(EPOCH FROM ("startedAt" - "createdAt")))::float8 AS max
      FROM "Job" WHERE "organizationId" = ${organizationId}::uuid AND "startedAt" > ${utc(since)} GROUP BY type`,
    db.job.findMany({ where: { organizationId, status: "FAILED", finishedAt: { gte: since } }, orderBy: { finishedAt: "desc" }, take: 15, select: { id: true, type: true, error: true, finishedAt: true, attempts: true } }),
    db.$queryRaw<{ provider: string; model: string; calls: number; failed: number; input: number; output: number; cost: number | null; ms: number | null }[]>`
      SELECT provider, model, count(*)::int AS calls, count(*) FILTER (WHERE ok = false)::int AS failed,
        COALESCE(sum("inputTokens"), 0)::float8 AS input, COALESCE(sum("outputTokens"), 0)::float8 AS output, sum("costUsd")::float8 AS cost,
        avg(EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::float8 AS ms
      FROM "AiCall" WHERE "organizationId" = ${organizationId}::uuid AND "startedAt" > ${utc(since)} GROUP BY provider, model ORDER BY calls DESC`,
    db.aiCall.groupBy({ by: ["provider", "model", "errorKind"], where: { organizationId, startedAt: { gte: since }, ok: false }, _count: { _all: true } }),
    db.aiCall.count({ where: { organizationId, startedAt: { gte: since }, attempt: { gt: 1 } } }),
    db.$queryRaw<{ purpose: string; calls: number; ms: number | null }[]>`
      SELECT purpose, count(*)::int AS calls, avg(EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::float8 AS ms
      FROM "AiCall" WHERE "organizationId" = ${organizationId}::uuid AND "startedAt" > ${utc(since)} AND ok = true GROUP BY purpose ORDER BY purpose`,
    db.aiCall.aggregate({ where: { organizationId, startedAt: { gte: new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z") } }, _sum: { costUsd: true } }),
    db.aiCooldown.findMany({ where: { until: { gt: new Date() } } }),
    db.$queryRaw<{ status: string | null; n: number }[]>`
      SELECT outputs->>'composed' AS status, count(*)::int AS n FROM "InventoryAnalysis"
      WHERE "organizationId" = ${organizationId}::uuid AND "createdAt" > ${utc(since)} AND outputs IS NOT NULL GROUP BY 1`,
    db.itemDesign.groupBy({ by: ["status"], where: { organizationId }, _count: { _all: true } }),
  ]);
  const total = calls.reduce((s, c) => s + c.calls, 0);
  const failures = calls.reduce((s, c) => s + c.failed, 0);
  return {
    hours,
    lanes: LANES.map((lane) => {
      const types = LANE_TYPES[lane] as string[];
      const of = (status: string) => jobs.filter((j) => j.status === status && types.includes(j.type)).reduce((s, j) => s + j._count._all, 0);
      const w = waiting.filter((x) => types.includes(x.type));
      const n = w.reduce((s, x) => s + x.waits, 0);
      return { lane, limit: limits[lane], running: of("RUNNING"), queued: of("QUEUED"), avgWaitSeconds: n ? w.reduce((s, x) => s + (x.avg ?? 0) * x.waits, 0) / n : null, maxWaitSeconds: w.length ? Math.max(...w.map((x) => x.max ?? 0)) : null };
    }),
    failed: failed.map((f) => ({ id: f.id, type: f.type, error: f.error?.slice(0, 200) ?? null, at: f.finishedAt?.toISOString() ?? null, attempts: f.attempts })),
    calls: calls.map((c) => ({ ...c, cost: c.cost ?? 0 })),
    errors: errors.map((e) => ({ provider: e.provider, model: e.model, kind: e.errorKind ?? "error", n: e._count._all })),
    errorRate: total ? failures / total : 0,
    retryRate: total ? retries / total : 0,
    stages,
    spentTodayUsd: Number(spentToday._sum.costUsd ?? 0),
    cooldowns: cooldowns.map((c) => ({ key: c.limitKey.split(":").slice(0, 2).join(":"), until: c.until.toISOString(), reason: c.reason })),
    composedRuns: research.reduce((s, r) => s + (r.status === "true" ? r.n : 0), 0),
    partialRuns: research.reduce((s, r) => s + (r.status !== "true" ? r.n : 0), 0),
    designs: designs.map((d) => ({ status: d.status, n: d._count._all })),
    renderer: { ...rendererStats },
  };
}
export type AiMonitor = Awaited<ReturnType<typeof getAiMonitor>>;
