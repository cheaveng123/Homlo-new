/**
 * HireNow image classifier: a small, free, self-hosted service that rates a
 * photo with the open NSFW.js model (https://github.com/infinitered/nsfwjs).
 *
 * The HireNow API (server/trust/auto-flags/runner.ts) sends each job photo
 * here when AUTO_FLAG_IMAGE_CLASSIFIER_URL is set, and flags the listing for
 * a moderator when the scores say sexual or suggestive content.
 *
 *   POST /classify   body: the image bytes (JPEG, PNG, WebP, GIF, AVIF, TIFF)
 *                    header: Authorization: Bearer <CLASSIFIER_TOKEN>
 *                    -> { "scores": { "porn": 0.01, "sexy": 0.02, "hentai": 0,
 *                                     "drawing": 0.03, "neutral": 0.94 },
 *                         "ms": 120 }
 *   GET  /health     -> { "ok": true, "model": "MobileNetV2" }
 *
 * It never downloads anything: the API sends the bytes, so the service
 * cannot be used to fetch other URLs. The model ships inside the nsfwjs
 * package, so nothing is downloaded at start-up either.
 *
 * Settings (environment):
 *   PORT              default 8080
 *   CLASSIFIER_TOKEN  shared secret, at least 24 characters (required unless
 *                     ALLOW_NO_TOKEN=true, for local testing only)
 *   NSFW_MODEL        MobileNetV2 (default, smallest) | MobileNetV2Mid | InceptionV3
 *   MAX_IMAGE_BYTES   default 8 MB
 */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import * as tf from "@tensorflow/tfjs";
import { setWasmPaths } from "@tensorflow/tfjs-backend-wasm";
import * as nsfwjs from "nsfwjs";
import sharp from "sharp";

const PORT = Number(process.env.PORT) || 8080;
const TOKEN = (process.env.CLASSIFIER_TOKEN ?? "").trim();
const MODEL_NAME = process.env.NSFW_MODEL?.trim() || "MobileNetV2";
const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_BYTES) || 8 * 1024 * 1024;
const MODEL_SIZE = MODEL_NAME === "InceptionV3" ? 299 : 224;

if (TOKEN.length < 24 && process.env.ALLOW_NO_TOKEN !== "true") {
  console.error("CLASSIFIER_TOKEN must be set (24+ characters). For local testing only: ALLOW_NO_TOKEN=true.");
  process.exit(1);
}

// WebAssembly backend: fast on plain CPUs, no native TensorFlow build needed.
const require = createRequire(import.meta.url);
setWasmPaths(join(dirname(require.resolve("@tensorflow/tfjs-backend-wasm")), "/"));
await tf.setBackend("wasm");
await tf.ready();
tf.enableProdMode();

const started = Date.now();
const model = await nsfwjs.load(MODEL_NAME, MODEL_NAME === "InceptionV3" ? { size: 299 } : undefined);
console.log(`[classifier] ${MODEL_NAME} loaded in ${Date.now() - started} ms (backend ${tf.getBackend()})`);

/** One image at a time keeps memory flat on a small instance. */
let queue = Promise.resolve();
function serial(work) {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

/** Image bytes -> NSFW.js scores keyed by lower-case class name. */
export async function classifyBytes(bytes) {
  // Decode any common format, apply EXIF rotation, drop transparency, and
  // scale to the model's input (NSFW.js itself stretches to a square too).
  const { data, info } = await sharp(bytes, { failOn: "error", limitInputPixels: 60_000_000 })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize(MODEL_SIZE, MODEL_SIZE, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return serial(async () => {
    const input = tf.tensor3d(new Int32Array(data), [info.height, info.width, 3], "int32");
    try {
      const predictions = await model.classify(input, 5);
      const scores = { drawing: 0, hentai: 0, neutral: 0, porn: 0, sexy: 0 };
      for (const p of predictions) scores[p.className.toLowerCase()] = Math.round(p.probability * 10_000) / 10_000;
      return scores;
    } finally {
      input.dispose();
    }
  });
}

function authorized(header) {
  if (!TOKEN) return true; // ALLOW_NO_TOKEN (local testing)
  const presented = Buffer.from(String(header ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(TOKEN);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  try {
    if (req.method === "GET" && (path === "/health" || path === "/")) {
      return send(res, 200, { ok: true, model: MODEL_NAME });
    }
    if (req.method !== "POST" || path !== "/classify") return send(res, 404, { error: "NOT_FOUND" });
    if (!authorized(req.headers.authorization)) return send(res, 401, { error: "UNAUTHORIZED" });
    if (Number(req.headers["content-length"] ?? 0) > MAX_IMAGE_BYTES) return send(res, 413, { error: "TOO_LARGE" });
    const body = await readBody(req);
    if (!body.length) return send(res, 400, { error: "EMPTY_BODY" });
    const t = Date.now();
    let scores;
    try {
      scores = await classifyBytes(body);
    } catch (error) {
      return send(res, 422, { error: "UNREADABLE_IMAGE", detail: String(error?.message ?? error).slice(0, 200) });
    }
    return send(res, 200, { scores, ms: Date.now() - t });
  } catch (error) {
    if (error?.status === 413) return send(res, 413, { error: "TOO_LARGE" });
    console.error("[classifier]", error);
    return send(res, 500, { error: "FAILED" });
  }
});

server.requestTimeout = 30_000;
server.listen(PORT, () => console.log(`[classifier] listening on :${PORT}`));

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => server.close(() => process.exit(0)));
