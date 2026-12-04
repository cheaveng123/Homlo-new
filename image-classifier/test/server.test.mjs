// Starts the real service on a free port and checks auth, health and scoring.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${PORT}`;
let child;

before(async () => {
  child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: String(PORT), CLASSIFIER_TOKEN: TOKEN },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("classifier did not start");
});
after(() => child?.kill());

const post = (body, token = TOKEN) =>
  fetch(`${base}/classify`, { method: "POST", body, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" } });

test("health", async () => {
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, model: "MobileNetV2" });
});

test("refuses a wrong or missing token", async () => {
  assert.equal((await post(new Uint8Array([1]), "nope")).status, 401);
  assert.equal((await fetch(`${base}/classify`, { method: "POST", body: "x" })).status, 401);
});

test("scores a photo: five classes adding up to about 1", async () => {
  const jpeg = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#3a7bd5" } }).jpeg().toBuffer();
  const res = await post(jpeg);
  assert.equal(res.status, 200);
  const { scores } = await res.json();
  assert.deepEqual(Object.keys(scores).sort(), ["drawing", "hentai", "neutral", "porn", "sexy"]);
  const sum = Object.values(scores).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 0.01, `sum ${sum}`);
});

test("rejects bytes that are not an image", async () => {
  assert.equal((await post(new TextEncoder().encode("not an image"))).status, 422);
});
