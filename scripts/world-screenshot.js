// Dev helper: screenshot the Ride page with the 3D world on. Serve dist on :4173 first.
// usage: [BASE_URL=http://127.0.0.1:4173] SHOT_DIR=/some/dir node scripts/world-screenshot.js <distance_m> <camera 0..3> <name> [width] [height]
const { chromium } = require('playwright');
(async () => {
  const [,, dist = '6000', cam = '0', out = 'w2', w = '1440', h = '900'] = process.argv;
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const ctx = await b.newContext({ viewport: { width: +w, height: +h }, deviceScaleFactor: 1 });
  await ctx.addInitScript(c => localStorage.setItem('cathill-world:v1', JSON.stringify({ enabled: true, route: 'alpe-dhuez', camera: +c, gps: false })), cam);
  const p = await ctx.newPage();
  p.on('pageerror', e => console.log('PAGEERR', e.message));
  await p.goto((process.env.BASE_URL || 'http://127.0.0.1:4173') + '/ride/index.html?world-sim');
  await p.waitForFunction(() => window.__cathillWorld, null, { timeout: 120000 });
  await p.evaluate(() => document.querySelector('compatibility-check')?.remove());
  await p.evaluate(() => document.querySelector('#watch-start').click());
  await p.waitForTimeout(1500);
  await p.evaluate(d => window.dispatchEvent(new CustomEvent('distance', { detail: { data: +d } })), dist);
  await p.waitForTimeout(5000);
  await p.screenshot({ path: require('path').resolve(process.env.SHOT_DIR || '.', `${out}.png`) });
  console.log(JSON.stringify(await p.evaluate(() => ({ ...window.__cathillWorld.info(), db: window.__cathillWorld.bridge.raw() && { d: window.__cathillWorld.bridge.raw().distance, v: window.__cathillWorld.bridge.raw().speedVirtual, slope: window.__cathillWorld.bridge.raw().slopeTarget, mode: window.__cathillWorld.bridge.raw().mode, p: window.__cathillWorld.bridge.raw().power } }))));
  await b.close();
})();
