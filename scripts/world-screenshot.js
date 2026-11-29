// Dev helper: screenshots of the 3D world on the built Ride page (serve dist first, default :4173).
// usage: [BASE_URL=http://127.0.0.1:4173] [POWER=watts held after the jump, default 0] [ROUTE=alpe-dhuez] [QUALITY=high|medium|low] [VIEW=bearing° [PANO=metres]] [UI=1] [SNAP=1] [WAIT=6000] node scripts/world-screenshot.js <out_dir> "<distance_m>:<camera 0-3>:<name>" ...
// Feeds trainer power so Auuki's watch starts, jumps Auuki's distance, hides the page UI unless UI=1.
const { chromium } = require('playwright');
(async () => {
  const [,, dir, ...specs] = process.argv;
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  for (const spec of specs) {
    const [dist, cam, name] = spec.split(':');
    const ctx = await b.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, serviceWorkers: 'block' });
    await ctx.addInitScript(([c, route, q]) => localStorage.setItem('cathill-world:v1', JSON.stringify({ enabled: true, route, camera: +c, gps: false, ...(q ? { qualityMode: q } : {}) })), [cam, process.env.ROUTE || 'alpe-dhuez', process.env.QUALITY || '']);
    const p = await ctx.newPage();
    p.on('console', m => { const t = m.text(); if (/\[world\]|error|warn/i.test(t)) console.log('CONSOLE', t.slice(0, 400)); });
    p.on('pageerror', e => console.log('PAGEERR', e.stack));
    await p.goto((process.env.BASE_URL || 'http://127.0.0.1:4173') + '/ride/index.html' + (process.env.SIM ? '?world-sim' : ''));
    await p.waitForFunction(() => window.__cathillWorld, null, { timeout: 180000 });
    await p.waitForFunction(() => window.__cathillWorld.bridge.raw(), null, { timeout: 30000 });
    await p.evaluate(() => { setInterval(() => { window.dispatchEvent(new CustomEvent('power', { detail: { data: window.__pw ?? 150 } })); window.dispatchEvent(new CustomEvent('cadence', { detail: { data: 85 } })); }, 250); });
    await p.waitForTimeout(1500);
    await p.evaluate(() => document.querySelector('#watch-start').dispatchEvent(new PointerEvent('pointerup')));   // Auuki's watch listens for pointerup, not click
    await p.waitForFunction(() => window.__cathillWorld.bridge.raw()?.watchStatus === 'started', null, { timeout: 30000 }).catch(() => console.log('not started'));
    for (let k = 0; k < 20; k++) {
      await p.evaluate(d => window.dispatchEvent(new CustomEvent('distance', { detail: { data: +d } })), dist);
      await p.waitForTimeout(700);
      const d = await p.evaluate(() => window.__cathillWorld.bridge.raw()?.distance ?? -1);
      if (k % 10 === 9) console.log('dbg', k, d, await p.evaluate(() => window.__cathillWorld.bridge.raw()?.watchStatus));
      if (Math.abs(d - dist) < 60) { await p.evaluate(w => { window.__pw = w; }, +(process.env.POWER || 0)); break; }
    }
    if (process.env.SNAP) await p.evaluate(() => window.__cathillWorld.setCameraSnap(true));   // camera without smoothing (slow software WebGL)
    if (process.env.VIEW) await p.evaluate(([v, h]) => window.__cathillWorld.setViewBearing(+v, +h), [process.env.VIEW, process.env.PANO || 0]);   // compass bearing; PANO=m lifts the camera
    if (!process.env.UI) await p.addStyleTag({ content: 'body > *:not(#world-root) { visibility: hidden !important; } #world-root { visibility: visible !important; }' });
    await p.waitForTimeout(+(process.env.WAIT || 6000));
    await p.screenshot({ path: require('path').resolve(dir, `${name}.png`) });
    console.log(name, JSON.stringify(await p.evaluate(() => ({ ...window.__cathillWorld.info(), d: window.__cathillWorld.bridge.raw()?.distance, horizonTris: window.__cathillWorld.horizon?.triangles }))));
    if (process.env.MEASURE) {
      const a = await p.evaluate(() => window.__cathillWorld.info());
      await p.evaluate(() => window.__cathillWorld.buildings.meshes.forEach(m => { m.parent.visible = false; }));
      await p.waitForTimeout(4000);
      const b2 = await p.evaluate(() => window.__cathillWorld.info());
      console.log(name, 'BUILDINGS calls', a.calls - b2.calls, 'tris', a.triangles - b2.triangles);
    }
    await ctx.close();
  }
  await b.close();
})();
