import "server-only";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Browser } from "playwright-core";
import { log } from "../log";
import { buildHtml, FIT_SCRIPT, type BuildInput } from "./html";
import { PROFILE_SIZE } from "./plan";

/*
 * HTML -> PNG with a local Chromium. This is an internal module (never an HTTP service, no paths or URLs from input).
 *
 *  - the page gets every asset embedded (data: URIs) and a CSP that allows nothing else;
 *  - the browser context is offline, every request is aborted, host names do not resolve, page JavaScript is off;
 *  - Chromium's sandbox is ON (set DESIGN_CHROMIUM_NO_SANDBOX=true only where the container itself is the isolation);
 *  - a bounded number of renders at a time, a hard time limit, a fresh context per render, the browser restarted after
 *    a crash, a timeout, or many renders.
 */

/** the final image: 3000x1800 for the catalog profile */
const SCALE = 3;
const RENDER_TIMEOUT_MS = 45_000;
const RECYCLE_AFTER = 60;
const CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.DESIGN_RENDER_CONCURRENCY) || 1));

export class RendererUnavailable extends Error {}

let browser: Promise<Browser> | null = null;
let renders = 0;
let active = 0;
const waiting: (() => void)[] = [];
export const rendererStats = { renders: 0, failures: 0, lastError: null as string | null, lastMs: null as number | null, available: null as boolean | null };

function assetsDir(...parts: string[]) {
  // the app runs from apps/web (next start, scripts, tests)
  for (const base of [process.cwd(), path.join(process.cwd(), "apps", "web")]) {
    const dir = path.join(base, "assets", "design", ...parts);
    if (existsSync(dir)) return dir;
  }
  throw new RendererUnavailable("קובצי העיצוב (assets/design) לא נמצאו");
}

let fontsCss: Promise<string> | null = null;
export function embeddedFonts(): Promise<string> {
  return (fontsCss ??= (async () => {
    const dir = assetsDir("fonts");
    let css = await readFile(path.join(dir, "fonts.css"), "utf8");
    const files = [...new Set([...css.matchAll(/url\(([a-z0-9-]+\.woff2)\)/g)].map((m) => m[1]!))];
    for (const f of files) {
      const data = (await readFile(path.join(dir, f))).toString("base64");
      css = css.split(`url(${f})`).join(`url(data:font/woff2;base64,${data})`);
    }
    return css;
  })());
}

export async function brandMarks(): Promise<{ gold: string; dark: string; logo: string }> {
  const dir = assetsDir("brand");
  const read = async (f: string) => `data:image/png;base64,${(await readFile(path.join(dir, f))).toString("base64")}`;
  return { gold: await read("mark_gold.png"), dark: await read("mark_dark.png"), logo: await read("logo_gold.png") };
}

/** the server's own Chromium (installed by railpack.json); on a developer machine playwright's own is used */
const systemChromium = () => (process.platform === "linux" && existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
/**
 * The server runs as the container's root, where Chromium's own sandbox cannot start: there the container is the
 * isolation (the page is our own HTML, no script, no network). DESIGN_CHROMIUM_NO_SANDBOX=false turns it back on.
 */
const sandboxed = () => (process.env.DESIGN_CHROMIUM_NO_SANDBOX ? process.env.DESIGN_CHROMIUM_NO_SANDBOX !== "true" : !systemChromium());

async function getBrowser(): Promise<Browser> {
  if (browser) {
    const b = await browser.catch(() => null);
    if (b?.isConnected()) return b;
    browser = null;
  }
  browser = (async () => {
    const { chromium } = await import("playwright-core");
    const b = await chromium.launch({
      executablePath: process.env.CHROME_PATH || systemChromium(),
      chromiumSandbox: sandboxed(),
      args: ["--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions", "--disable-background-networking", "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND"],
      timeout: 30_000,
    });
    b.on("disconnected", () => {
      browser = null;
    });
    return b;
  })();
  try {
    const b = await browser;
    rendererStats.available = true;
    return b;
  } catch (err) {
    browser = null;
    rendererStats.available = false;
    rendererStats.lastError = err instanceof Error ? err.message.slice(0, 400) : String(err);
    throw new RendererUnavailable(`מנוע הרינדור (Chromium) אינו זמין בשרת: ${rendererStats.lastError.split("\n")[0]}`);
  }
}

export async function closeRenderer() {
  const b = browser;
  browser = null;
  if (b) await b.then((x) => x.close()).catch(() => undefined);
}

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

export interface Rendered {
  png: Buffer;
  width: number;
  height: number;
  warnings: string[];
  ms: number;
}

export async function renderCover(input: Omit<BuildInput, "fontsCss">, opts: { scale?: number } = {}): Promise<Rendered> {
  const html = buildHtml({ ...input, fontsCss: await embeddedFonts() });
  const { w, h } = PROFILE_SIZE[input.plan.profile];
  const scale = opts.scale ?? SCALE;
  return withSlot(async () => {
    const started = Date.now();
    const b = await getBrowser();
    const context = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: scale, javaScriptEnabled: false, offline: true, acceptDownloads: false, serviceWorkers: "block" });
    let timer: NodeJS.Timeout | null = null;
    try {
      const work = (async () => {
        await context.route("**/*", (route) => route.abort());
        const page = await context.newPage();
        await page.setContent(html, { waitUntil: "load", timeout: 20_000 });
        const warnings = (await page.evaluate(FIT_SCRIPT)) as string[];
        const png = await page.screenshot({ type: "png", timeout: 20_000 });
        return { png, width: w * scale, height: h * scale, warnings, ms: Date.now() - started };
      })();
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("תם הזמן לרינדור")), RENDER_TIMEOUT_MS);
      });
      const out = await Promise.race([work, limit]);
      renders++;
      rendererStats.renders++;
      rendererStats.lastMs = out.ms;
      return out;
    } catch (err) {
      rendererStats.failures++;
      rendererStats.lastError = err instanceof Error ? err.message.slice(0, 400) : String(err);
      log.warn("cover render failed", { err });
      // a hung or crashed browser is replaced
      await closeRenderer();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      await context.close().catch(() => undefined);
      if (renders >= RECYCLE_AFTER && active <= 1) {
        renders = 0;
        await closeRenderer();
      }
    }
  });
}

/** An A4 PDF of our own HTML, in the same closed browser context as the covers (no network, no page script). */
export async function renderPdf(html: string, opts: { footer?: string } = {}): Promise<Buffer> {
  return withSlot(async () => {
    const b = await getBrowser();
    const context = await b.newContext({ javaScriptEnabled: false, offline: true, acceptDownloads: false, serviceWorkers: "block" });
    let timer: NodeJS.Timeout | null = null;
    try {
      const work = (async () => {
        await context.route("**/*", (route) => route.abort());
        const page = await context.newPage();
        await page.setContent(html, { waitUntil: "load", timeout: 20_000 });
        return page.pdf({
          format: "A4",
          printBackground: true,
          margin: { top: "14mm", bottom: "16mm", left: "12mm", right: "12mm" },
          displayHeaderFooter: true,
          headerTemplate: "<span></span>",
          footerTemplate: `<div style="width:100%;font-size:8px;text-align:center;direction:rtl;color:#777">${opts.footer ?? ""} · <span class="pageNumber"></span> / <span class="totalPages"></span></div>`,
        });
      })();
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("תם הזמן להפקת הדוח")), RENDER_TIMEOUT_MS);
      });
      return await Promise.race([work, limit]);
    } catch (err) {
      log.warn("pdf render failed", { err });
      await closeRenderer();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      await context.close().catch(() => undefined);
    }
  });
}
