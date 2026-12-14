// The background-removal model: fetched once into CUTOUT_MODEL_DIR (about 970 MB) and verified by its checksum.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const MODEL = {
  file: "BiRefNet-general-epoch_244.onnx",
  url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/BiRefNet-general-epoch_244.onnx",
  bytes: 972666916,
  md5: "7a35a0141cbbc80de11d9c9a28f52697",
  size: 1024,
};

export const modelDir = () => path.resolve(process.env.CUTOUT_MODEL_DIR || ".data/models");

/** The model's path; downloads it first when it is not there. A partial or wrong download is never used. */
export async function ensureModel() {
  const file = path.join(modelDir(), MODEL.file);
  const have = await stat(file).catch(() => null);
  if (have?.size === MODEL.bytes) return file;
  await mkdir(modelDir(), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  try {
    const res = await fetch(MODEL.url);
    if (!res.ok || !res.body) throw new Error(`model download failed: HTTP ${res.status}`);
    const hash = createHash("md5");
    const meter = new Transform({
      transform(chunk, _enc, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(part));
    if (hash.digest("hex") !== MODEL.md5) throw new Error("model download is corrupt (checksum mismatch)");
    await rename(part, file);
    return file;
  } finally {
    await rm(part, { force: true });
  }
}
