import { afterEach, describe, expect, it, vi } from "vitest";
import { probeAgent } from "@/lib/capture/drivers/agent";

const hello = { product: "avot-capture-agent", version: "0.4.1", apiVersion: 1, paired: true, deviceId: "d", deviceName: "קנון", serverOrigin: "https://x", camera: { kind: "CANON", model: "Canon EOS R7", connected: true } };
const ok = () => new Response(JSON.stringify(hello), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("looking for the local Capture Agent", () => {
  it("one missed answer is not 'no agent': it looks again", async () => {
    const f = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", f);
    const r = await probeAgent("http://127.0.0.1:47800", { gapMs: 1 });
    expect(r?.camera.model).toBe("Canon EOS R7");
    expect(f).toHaveBeenCalledTimes(3);
  });
  it("after every look failed it is null, and a refusal is not retried forever", async () => {
    const f = vi.fn().mockResolvedValue(new Response("{}", { status: 403 }));
    vi.stubGlobal("fetch", f);
    expect(await probeAgent("http://127.0.0.1:47800", { attempts: 2, gapMs: 1 })).toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("something else answering on the port is not the agent", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ product: "other" }), { status: 200 })));
    expect(await probeAgent("http://127.0.0.1:47800", { attempts: 1 })).toBeNull();
  });
  it("a look that never answers is cut at the timeout", async () => {
    vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))))));
    const t0 = Date.now();
    expect(await probeAgent("http://127.0.0.1:47800", { attempts: 2, timeoutMs: 30, gapMs: 1 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
