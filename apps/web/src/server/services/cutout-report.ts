import "server-only";
import { db } from "../db";
import { costUsd } from "../cutout/cost";

export interface CutoutPeriod {
  label: string;
  runs: number;
  failed: number;
  photos: number;
  avgSeconds: number | null;
  peakGb: number | null;
  costUsd: number;
}

/** The measured runs of the background-removal model, per month (newest first) and in total. */
export async function cutoutReport(organizationId: string): Promise<{ months: CutoutPeriod[]; total: CutoutPeriod }> {
  const rows = await db.cutoutRun.findMany({
    where: { organizationId },
    select: { assetId: true, ok: true, ms: true, cpuMs: true, peakMb: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
  const period = (label: string, list: typeof rows): CutoutPeriod => {
    const ok = list.filter((r) => r.ok);
    return {
      label,
      runs: list.length,
      failed: list.length - ok.length,
      photos: new Set(ok.map((r) => r.assetId)).size,
      avgSeconds: ok.length ? ok.reduce((s, r) => s + r.ms, 0) / ok.length / 1000 : null,
      peakGb: ok.length ? Math.max(...ok.map((r) => r.peakMb)) / 1024 : null,
      costUsd: list.reduce((s, r) => s + costUsd(r), 0),
    };
  };
  const byMonth = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.createdAt.toLocaleDateString("he-IL", { month: "long", year: "numeric", timeZone: "Asia/Jerusalem" });
    byMonth.set(key, [...(byMonth.get(key) ?? []), r]);
  }
  return { months: [...byMonth].map(([label, list]) => period(label, list)), total: period("סך הכול", rows) };
}
