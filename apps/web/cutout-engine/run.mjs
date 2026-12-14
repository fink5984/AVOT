// Runs cli.mjs on a picture held in memory. Used by the website (engine "local") and by the separate service.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** `cli` is the absolute path of cli.mjs (passed in: a bundled caller cannot work it out from its own location). */
export async function runCli(cli, image, timeoutMs = 15 * 60 * 1000) {
  const dir = await mkdtemp(path.join(tmpdir(), "cutout-"));
  try {
    const input = path.join(dir, "in");
    const output = path.join(dir, "mask.png");
    await writeFile(input, image);
    const stdout = await new Promise((resolve, reject) => {
      execFile(process.execPath, [cli, input, output], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, out, errOut) => {
        if (err) reject(new Error(`cutout engine failed: ${String(errOut || err.message).slice(-400)}`));
        else resolve(out);
      });
    });
    return { mask: await readFile(output), metrics: JSON.parse(stdout) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
