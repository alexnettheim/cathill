#!/usr/bin/env node
// End-to-end check of the trainer → Auuki → CATHILL World data path, in a real browser, against the
// built Ride page (run `npm run build:ride` first). Needs Playwright with Chromium.
//
// Trainer readings are injected as the window events Auuki's Bluetooth layer emits after parsing FTMS
// data (`power`, `cadence`), so everything downstream is the shipped code: Auuki's speed model,
// distance, recording, and the world. What this cannot cover is the radio link itself; that still
// needs a real trainer.

"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const assert = require("assert");

let chromium;
try { ({ chromium } = require("playwright")); }
catch (_) { console.error("test-world-e2e: Playwright is not installed (npm i -g playwright && npx playwright install chromium)"); process.exit(2); }

const DIST = path.join(__dirname, "dist");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };

function serve() {
  const server = http.createServer((req, res) => {
    const file = path.join(DIST, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(r => server.listen(0, "127.0.0.1", () => r(server)));
}

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(() => localStorage.setItem("cathill-world:v1", JSON.stringify({ enabled: true, route: "alpe-dhuez", camera: 0, gps: false })));
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const results = [];
  // Software WebGL can drop below 1 fps with the full scene, which starves Playwright's
  // "stable element" wait; dispatch clicks directly instead.
  const click = sel => page.evaluate(s => document.querySelector(s).click(), sel);
  const check = (name, fn) => { try { fn(); results.push(["ok", name]); } catch (e) { results.push(["FAIL", `${name}: ${e.message}`]); } };

  try {
    await page.goto(`${base}/ride/index.html`);
    await page.waitForFunction(() => window.__cathillWorld, null, { timeout: 120000 });

    // a steady 250 W at 90 rpm, delivered 4×/s like a trainer
    await page.evaluate(() => {
      const send = (t, d) => window.dispatchEvent(new CustomEvent(t, { detail: { data: d } }));
      window.__trainer = { watts: 250 };
      window.__trainerTimer = setInterval(() => { send("power", window.__trainer.watts); send("cadence", 90); }, 250);
    });
    const snap = () => page.evaluate(() => {
      const w = window.__cathillWorld, db = w.bridge.raw();
      const f = w.bridge.frame();
      return {
        distance: db.distance, speed: db.speedVirtual, slope: db.slopeTarget, mode: db.mode, powerTarget: db.powerTarget,
        watch: db.watchStatus, worldS: f.s, worldDistance: f.distance, bridgeDistance: f.recordedDistance, expectedGrade: w.route.gradeAtDistance(db.distance),
        lastRecord: db.records?.filter(r => r.timestamp).slice(-1)[0] ?? null, lat: db.position_lat, lon: db.position_long,
        gradesSent: w.bridge.stats.gradesSent,
        stepTarget: (() => { const st = db.workout?.intervals?.[db.intervalIndex]?.steps?.[db.stepIndex]; return st?.power !== undefined ? st.power * db.ftp : null; })(),
      };
    });

    await page.waitForFunction(() => window.__cathillWorld.bridge.raw(), null, { timeout: 15000 });
    const before = await snap();
    if (before.watch !== "started") await click("#watch-start");
    await page.waitForFunction(() => window.__cathillWorld.bridge.raw()?.watchStatus === "started", null, { timeout: 45000 });
    const t0 = await snap();
    await page.waitForTimeout(12000);
    const flat = await snap();

    check("Auuki turns trainer power into distance", () => {
      assert(flat.distance > t0.distance + 30, `distance ${t0.distance.toFixed(1)} → ${flat.distance.toFixed(1)} m in 12 s at 250 W`);
      assert(flat.speed > 5 && flat.speed < 14, `speedVirtual ${flat.speed.toFixed(2)} m/s on the valley floor`);
    });
    check("World places the rider at Auuki's distance", () => {
      // the bridge's distance is Auuki's exactly; the drawn rider eases/extrapolates around it, which
      // depends on frame rate (software WebGL here can take seconds per frame)
      assert(Math.abs(flat.bridgeDistance - flat.distance) < 0.01, `bridge ${flat.bridgeDistance} vs Auuki ${flat.distance}`);
      assert(Math.abs(flat.worldDistance - flat.distance) < flat.speed * 2.5 + 2, `drawn ${flat.worldDistance.toFixed(1)} vs Auuki ${flat.distance.toFixed(1)}`);
    });
    check("World leaves ERG mode and the power target alone", () => {
      assert.strictEqual(flat.mode, before.mode, `mode ${before.mode} → ${flat.mode}`);
      // the target is whatever the workout step prescribes; the world must not change it
      if (flat.stepTarget !== null) assert(Math.abs(flat.powerTarget - flat.stepTarget) <= 1, `target ${flat.powerTarget} vs step ${flat.stepTarget}`);
    });

    // jump onto the climb proper (test shortcut through Auuki's own distance setter)
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("distance", { detail: { data: 3000 } })));
    await page.waitForTimeout(8000);
    const climb = await snap();
    check("Road grade is fed back into Auuki's slopeTarget", () => {
      assert(climb.slope >= 3 && climb.slope <= 14, `slopeTarget ${climb.slope} % on the climb`);
      assert(Math.abs(climb.slope - climb.expectedGrade) <= 1.5, `slopeTarget ${climb.slope} vs road ${climb.expectedGrade.toFixed(2)} %`);
      assert(climb.slope * 2 === Math.round(climb.slope * 2), "0.5 % steps");
    });
    check("Auuki's speed model slows down on the climb", () => {
      assert(climb.speed < flat.speed * 0.7, `climb ${climb.speed.toFixed(2)} vs flat ${flat.speed.toFixed(2)} m/s`);
    });
    check("Recorded activity carries the climb's grade and distance", () => {
      assert(climb.lastRecord, "no records");
      assert(climb.lastRecord.grade >= 3 && climb.lastRecord.grade <= 14 && Math.abs(climb.lastRecord.grade - climb.slope) <= 2.5, `record grade ${climb.lastRecord.grade} vs ${climb.slope}`);
      assert(climb.lastRecord.distance > 3000, `record distance ${climb.lastRecord.distance}`);
    });
    check("Grade updates are rate-limited (≤ 1 per second)", () => {
      assert(climb.gradesSent <= 25, `${climb.gradesSent} updates in ~20 s`);
    });

    // GPS track option: positions on the real road, as FIT semicircles
    await click("#world-hud .wh-gps");
    await page.waitForTimeout(2500);
    const gps = await snap();
    check("Optional GPS writes real coordinates for the activity", () => {
      const lat = gps.lat / 2 ** 31 * 180, lon = gps.lon / 2 ** 31 * 180;
      assert(Math.abs(lat - 45.07) < 0.04 && Math.abs(lon - 6.05) < 0.04, `lat ${lat} lon ${lon}`);
    });
    await click("#world-hud .wh-gps");

    await click("#world-toggle");
    await page.waitForTimeout(500);
    const off = await snap();
    check("Turning the world off puts Auuki back on a flat road", () => assert.strictEqual(off.slope, 0));

    const info = await page.evaluate(() => window.__cathillWorld.info());
    console.log(`render: ${info.triangles.toLocaleString()} triangles, ${info.calls} draw calls (software WebGL here; measure fps on real hardware)`);
    check("No page errors", () => assert.deepStrictEqual(errors.filter(e => !/fetch/i.test(e)), []));
  } finally {
    await browser.close();
    server.close();
  }
  for (const [s, n] of results) console.log(`${s === "ok" ? "✓" : "✗"} ${n}`);
  const failed = results.filter(r => r[0] !== "ok").length;
  console.log(failed ? `${failed} failed` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
