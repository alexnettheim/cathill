// CATHILL World renderer: a real climb, built from a route pack, drawn behind the Ride page.
// Position, speed and effort come from Auuki through the bridge; this file only draws.
//
// This module owns pack loading, the shared scene context, the camera, the frame loop and the
// public API. Scene content lives in focused modules that each take the shared `ctx`:
//   sky.js (renderer, scene, lights) · terrain.js · road.js · vegetation.js · buildings.js ·
//   overlays.js (side roads, rivers) · rider.js · hud.js · util.js (shared helpers)

import * as THREE from 'three';
import { parsePack, createRoute, heightGrid, clamp, lerp } from './route.js';
import { createBridge } from './bridge.js';
import { SUN_DIR, V3 } from './util.js';
import { createStage } from './sky.js';
import { buildTerrain, loadGroundTextures } from './terrain.js';
import { buildRoad } from './road.js';
import { buildForests } from './vegetation.js';
import { buildBuildings } from './buildings.js';
import { buildRibbons } from './overlays.js';
import { createRider } from './rider.js';
import { createHud } from './hud.js';

const ROUTES = {
    'alpe-dhuez': new URL('./routes/alpe-dhuez.pack', import.meta.url),
};

export async function mountWorld({ root, hud, settings, onSettings, devSim = false, initialDb = () => null }) {
    const url = ROUTES[settings.route] || ROUTES['alpe-dhuez'];
    const groundP = loadGroundTextures(null);   // decodes the ground photos while the pack downloads
    const res = await fetch(url);
    if (!res.ok) throw new Error(`route pack ${res.status}`);
    const pack = parsePack(await res.arrayBuffer());
    const route = createRoute(pack);
    const { meta } = pack;
    const near = heightGrid(meta.near, pack.data.nearH, meta.height);
    const far = heightGrid(meta.far, pack.data.farH, meta.height);
    const groundAt = (x, z) => near.contains(x, z, near.sp) ? near.at(x, z) : far.at(x, z);
    const { X, Z, Y, TX, TZ, K, STEP, N } = route;

    // spatial hash of road samples, for keeping trees and houses off the road
    const HC = 40, hmap = new Map(), hk = (a, b) => a * 100003 + b;
    for (let i = 0; i < N; i += 2) { const k = hk(Math.floor(X[i] / HC), Math.floor(Z[i] / HC)); if (!hmap.has(k)) hmap.set(k, []); hmap.get(k).push(i); }
    function nearestRoad(x, z, maxD) {
        const r = Math.ceil(maxD / HC), cx = Math.floor(x / HC), cz = Math.floor(z / HC); let bd = maxD * maxD, bi = -1;
        for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) { const arr = hmap.get(hk(cx + a, cz + b)); if (!arr) continue; for (const i of arr) { const d = (X[i] - x) ** 2 + (Z[i] - z) ** 2; if (d < bd) { bd = d; bi = i; } } }
        return { d: Math.sqrt(bd), i: bi };
    }

    // ── stage and shared context ──
    // Build order matches the original single-file renderer so object/material ids (and with
    // them three's render-sort tie-breaks) are unchanged.
    const { renderer, scene, camera, sun, pixelRatio: pr0 } = createStage(root);
    let pixelRatio = pr0;
    const ground = await groundP;
    ground.albedo.anisotropy = ground.normal.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    const ctx = { THREE, scene, renderer, camera, route, pack, meta, near, far, groundAt, nearestRoad, ground };

    buildTerrain(ctx);
    buildRoad(ctx);
    const forest = buildForests(ctx);
    const buildings = buildBuildings(ctx);
    buildRibbons(ctx);

    const riderApi = createRider();
    const { group: rider, wheels, body, poseLegs } = riderApi;
    scene.add(rider);

    const ui = createHud({ hud, route, meta, settings, onSettings });

    // ── data source ──
    const bridge = createBridge({ route, gps: !!settings.gps, initialDb: initialDb() });
    const setGps = on => { settings.gps = on; ui.setGpsPressed(on); bridge.setGps(on); onSettings({ gps: on }); };
    setGps(!!settings.gps);
    ui.onGpsClick(() => setGps(!settings.gps));
    // Free-ride road feel: ask Auuki for SIM (trainer follows the grade) and scale it by difficulty.
    const DIFFS = [0.5, 0.75, 1];
    bridge.setSimDifficulty(settings.simDifficulty ?? 1);
    ui.onSimClick(() => bridge.requestMode(bridge.raw()?.mode === 'sim' ? 'erg' : 'sim'));
    ui.onDifficultyClick(() => {
        const next = DIFFS[(DIFFS.indexOf(settings.simDifficulty ?? 1) + 1) % DIFFS.length];
        settings.simDifficulty = next; bridge.setSimDifficulty(next); onSettings({ simDifficulty: next });
    });
    if (devSim) import('./devsim.js').then(m => m.startDevSim());

    // ── camera, resize, loop ──
    const camPos = new THREE.Vector3(), camLook = new THREE.Vector3(); let camInit = false;
    function updateCamera(dt, p, fwd) {
        // chase framing keeps the rider in the upper half, clear of the Ride page's bottom panels
        const right = V3(fwd.z, 0, -fwd.x); let want, look = p.clone().add(V3(0, -0.6, 0)).addScaledVector(fwd, 5);
        const mode = ui.camera;
        if (mode === 'chase') want = p.clone().addScaledVector(fwd, -6.5).add(V3(0, 2.7, 0));
        else if (mode === 'side') want = p.clone().addScaledVector(right, -5.5).addScaledVector(fwd, 1.5).add(V3(0, 1.5, 0));
        else if (mode === 'high') { want = p.clone().addScaledVector(fwd, -30).add(V3(0, 24, 0)); look = p.clone().addScaledVector(fwd, 12); }
        else { want = p.clone().add(V3(0, 1.62, 0)).addScaledVector(fwd, 0.25); look = p.clone().add(V3(0, 1.3, 0)).addScaledVector(fwd, 20); }
        const floor = groundAt(want.x, want.z) + 1.4; if (want.y < floor) want.y = floor;
        if (!camInit || camPos.distanceTo(want) > 60) { camPos.copy(want); camLook.copy(look); camInit = true; }   // first frame or a jump
        const k = mode === 'rider' ? 1 : 1 - Math.exp(-dt * 3.2);
        camPos.lerp(want, k); camLook.lerp(look, mode === 'rider' ? 1 : 1 - Math.exp(-dt * 6));
        const f2 = groundAt(camPos.x, camPos.z) + 1.1; if (camPos.y < f2) camPos.y = f2;
        camera.position.copy(camPos); camera.lookAt(camLook);
    }
    function resize() {
        const w = root.clientWidth || innerWidth, h = root.clientHeight || innerHeight;
        renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
    }
    const ro = new ResizeObserver(resize); ro.observe(root); resize();

    let active = false, raf = 0, last = 0, frames = 0, fpsT = 0, lean = 0, crank = 0, smoothSpeed = 0, onRide = true;
    const stats = { fps: 0, pixelRatio };
    addEventListener('db:page', e => { onRide = (e.detail?.data?.page ?? 'home') === 'home'; });
    function frame(now) {
        raf = requestAnimationFrame(frame);
        if (!onRide || document.hidden) { last = now; return; }
        const dt = last ? Math.min(0.1, (now - last) / 1000) : 0.016; last = now;
        const st = bridge.frame();
        const s = st.s, i = clamp(Math.round(s / STEP), 0, N - 1);
        const fwd = V3(TX[i] * st.dir, 0, TZ[i] * st.dir), lane = 1.4;
        const p = V3(route.sample(X, s) - fwd.z * lane, route.sample(Y, s) + 0.06, route.sample(Z, s) + fwd.x * lane);
        rider.position.copy(p); rider.rotation.y = Math.atan2(fwd.x, fwd.z);
        rider.rotation.x = -Math.atan(st.grade / 100);
        smoothSpeed = lerp(smoothSpeed, st.speed, 1 - Math.exp(-dt * 4));
        const leanT = clamp(Math.atan(smoothSpeed * smoothSpeed * route.sample(K, s) * st.dir / 9.81), -0.6, 0.6);
        lean = lerp(lean, leanT, 1 - Math.exp(-dt * 5)); rider.rotation.z = -lean;
        for (const w of wheels) w.rotation.x += smoothSpeed * dt / 0.335;
        crank += (st.running ? st.cadence : 0) / 60 * Math.PI * 2 * dt; poseLegs(crank);
        riderApi.update(dt, { speed: smoothSpeed, cadence: st.cadence, power: st.power, grade: st.grade, lean, running: st.running });
        body.rotation.x = st.running && st.power > st.powerTarget * 1.15 && st.grade > 6 ? Math.sin(crank) * 0.03 : 0;
        rider.visible = ui.camera !== 'rider';
        sun.position.copy(p).addScaledVector(SUN_DIR, 400); sun.target.position.copy(p);
        updateCamera(dt, p, fwd);
        forest.update(camera, dt);
        renderer.render(scene, camera);

        if (frames % 6 === 0) ui.update(st, s);
        if (frames % 10 === 0) ui.drawProfile(s);

        frames++;
        if (!fpsT) fpsT = now;
        if (now - fpsT > 2500) {   // adaptive resolution: hold ~60 fps on integrated graphics
            stats.fps = frames * 1000 / (now - fpsT); frames = 0; fpsT = now;
            const target = stats.fps < 45 ? Math.max(0.75, pixelRatio - 0.25) : stats.fps > 58 ? Math.min(Math.min(devicePixelRatio || 1, 1.5), pixelRatio + 0.125) : pixelRatio;
            if (target !== pixelRatio) { pixelRatio = target; stats.pixelRatio = target; renderer.setPixelRatio(target); resize(); }
        }
    }

    const api = {
        stats, route, bridge, buildings,
        setActive(on) {
            if (on === active) return;
            active = on; bridge.setEnabled(on);
            if (on) { last = 0; raf = requestAnimationFrame(frame); }
            else cancelAnimationFrame(raf);
        },
        info() { return { triangles: renderer.info.render.triangles, calls: renderer.info.render.calls, fps: stats.fps, pixelRatio: stats.pixelRatio }; },
    };
    window.__cathillWorld = api;   // for diagnostics and the end-to-end test
    return api;
}
