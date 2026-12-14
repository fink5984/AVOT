// The cutout engine as a service of its own, for the day it should not share the website's machine.
//   start:   node cutout-engine/server.mjs          (from apps/web)
//   env:     PORT, CUTOUT_SERVICE_TOKEN (required), CUTOUT_THREADS, CUTOUT_MODEL_DIR
//   website: CUTOUT_ENGINE=remote, CUTOUT_SERVICE_URL=http://<service>, the same CUTOUT_SERVICE_TOKEN
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { runCli } from "./run.mjs";

const token = process.env.CUTOUT_SERVICE_TOKEN;
if (!token || token.length < 24) throw new Error("CUTOUT_SERVICE_TOKEN (24+ characters) is required");
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const MAX_BYTES = 20 * 1024 * 1024;
let chain = Promise.resolve(); // one photo at a time

const authorized = (header) => {
  const want = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
};

createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") return res.writeHead(200).end("ok");
  if (req.method !== "POST" || req.url !== "/mask") return res.writeHead(404).end();
  if (!authorized(req.headers.authorization)) return res.writeHead(401).end();
  try {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BYTES) return res.writeHead(413).end();
      chunks.push(c);
    }
    const run = chain.then(() => runCli(cli, Buffer.concat(chunks)));
    chain = run.catch(() => undefined);
    const { mask, metrics } = await run;
    res.writeHead(200, { "content-type": "image/png", "x-cutout-metrics": JSON.stringify(metrics) }).end(mask);
  } catch (err) {
    console.error(err);
    res.writeHead(500).end("cutout failed");
  }
}).listen(Number(process.env.PORT) || 8080);
