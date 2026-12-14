// One photo -> one mask, in a process of its own: the model takes about 6 GB while it works, and all of it is given
// back when this process ends. Usage: node cli.mjs <input image> <output mask.png>; prints the measurements as JSON.
import { readFile, writeFile } from "node:fs/promises";
import { setPriority } from "node:os";
import ort from "onnxruntime-node";
import sharp from "sharp";
import { ensureModel, MODEL } from "./model.mjs";

const [input, output] = process.argv.slice(2);
const started = Date.now();
try {
  setPriority(10); // the website comes first
} catch {
  /* not allowed on this system: run at normal priority */
}

const N = MODEL.size;
const session = await ort.InferenceSession.create(await ensureModel(), {
  intraOpNumThreads: Math.max(1, Number(process.env.CUTOUT_THREADS) || 8),
  interOpNumThreads: 1,
  enableCpuMemArena: false,
  enableMemPattern: false,
});

// squeezed to the model's square on purpose: only the MASK is computed here, and it is stretched back to the photo's
// own proportions afterwards. The photo itself is never resized.
const rgb = await sharp(await readFile(input)).resize(N, N, { fit: "fill" }).removeAlpha().toColourspace("srgb").raw().toBuffer();
let max = 1;
for (let i = 0; i < rgb.length; i++) if (rgb[i] > max) max = rgb[i];
const mean = [0.485, 0.456, 0.406];
const std = [0.229, 0.224, 0.225];
const tensor = new Float32Array(3 * N * N);
for (let i = 0; i < N * N; i++) for (let c = 0; c < 3; c++) tensor[c * N * N + i] = (rgb[i * 3 + c] / max - mean[c]) / std[c];

const result = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", tensor, [1, 3, N, N]) });
const logits = result[session.outputNames[0]].data;
let lo = Infinity;
let hi = -Infinity;
const prob = new Float32Array(N * N);
for (let i = 0; i < N * N; i++) {
  prob[i] = 1 / (1 + Math.exp(-logits[i]));
  if (prob[i] < lo) lo = prob[i];
  if (prob[i] > hi) hi = prob[i];
}
const mask = Buffer.alloc(N * N);
for (let i = 0; i < N * N; i++) mask[i] = Math.round(((prob[i] - lo) / (hi - lo + 1e-8)) * 255);
await writeFile(output, await sharp(mask, { raw: { width: N, height: N, channels: 1 } }).png().toBuffer());

const cpu = process.cpuUsage();
process.stdout.write(
  JSON.stringify({
    ms: Date.now() - started,
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    peakMb: Math.round(process.resourceUsage().maxRSS / 1024),
  }),
);
