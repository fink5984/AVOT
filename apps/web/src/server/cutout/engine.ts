import "server-only";
import path from "node:path";
import { pathToFileURL } from "node:url";

/*
 * Where the background-removal model runs. CUTOUT_ENGINE:
 *   local  (default)  a child process on the website's own machine
 *   remote            the separate service (cutout-engine/server.mjs) at CUTOUT_SERVICE_URL
 *   off               no automatic cutting: photos are treated as before
 */
export type EngineName = "local" | "remote" | "off";

export function engineName(): EngineName {
  const v = process.env.CUTOUT_ENGINE;
  return v === "off" || v === "remote" ? v : "local";
}

export interface CutoutMetrics {
  ms: number;
  cpuMs: number;
  peakMb: number;
}

export interface MaskResult {
  /** grey PNG, square; stretched back to the photo's size by the caller */
  mask: Buffer;
  metrics: CutoutMetrics;
  engine: EngineName;
}

export async function requestMask(image: Buffer): Promise<MaskResult> {
  const engine = engineName();
  if (engine === "off") throw new Error("חיתוך אוטומטי כבוי (CUTOUT_ENGINE=off)");
  if (engine === "remote") {
    const url = process.env.CUTOUT_SERVICE_URL;
    if (!url) throw new Error("CUTOUT_SERVICE_URL is required when CUTOUT_ENGINE=remote");
    const res = await fetch(new URL("/mask", url), {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CUTOUT_SERVICE_TOKEN ?? ""}`, "content-type": "image/jpeg" },
      body: new Uint8Array(image),
      signal: AbortSignal.timeout(15 * 60 * 1000),
    });
    if (!res.ok) throw new Error(`cutout service: HTTP ${res.status}`);
    const metrics = JSON.parse(res.headers.get("x-cutout-metrics") ?? "{}") as CutoutMetrics;
    return { mask: Buffer.from(await res.arrayBuffer()), metrics, engine };
  }
  // loaded at run time and not bundled: the engine is plain Node that also runs on its own
  const dir = path.join(process.cwd(), "cutout-engine");
  const { runCli } = (await import(/* webpackIgnore: true */ pathToFileURL(path.join(dir, "run.mjs")).href)) as {
    runCli: (cli: string, image: Buffer) => Promise<{ mask: Buffer; metrics: CutoutMetrics }>;
  };
  return { ...(await runCli(path.join(dir, "cli.mjs"), image)), engine };
}
