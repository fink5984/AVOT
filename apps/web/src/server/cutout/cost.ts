/*
 * What one cut cost, from what was measured while it ran and the host's published usage prices
 * (docs.railway.com/reference/pricing/plans, read 2026-12-14). Override when the price or the host changes.
 * Memory is counted at its peak for the whole run, so the figure leans high.
 */
export const rates = () => ({
  ramPerGbMinute: Number(process.env.CUTOUT_USD_PER_GB_MINUTE) || 0.000231,
  cpuPerVcpuMinute: Number(process.env.CUTOUT_USD_PER_VCPU_MINUTE) || 0.000463,
});

export function costUsd(m: { ms: number; cpuMs: number; peakMb: number }, r = rates()): number {
  return (m.peakMb / 1024) * (m.ms / 60_000) * r.ramPerGbMinute + (m.cpuMs / 60_000) * r.cpuPerVcpuMinute;
}
