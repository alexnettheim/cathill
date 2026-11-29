// CATHILL World renderer: a real climb, built from a route pack, drawn behind the Ride page.
// Position, speed and effort come from Auuki through the bridge; this file only draws.
//
// This module owns pack loading, the shared scene context, the camera, the frame loop and the
// public API. Scene content lives in focused modules that each take the shared `ctx`:
//   sky.js (renderer, scene, lights) · terrain.js · road.js · vegetation.js · buildings.js ·
//   overlays.js (side roads, rivers) · rider.js · hud.js · util.js (shared helpers)

import * as THREE from 'three';
import { parsePack, inflatePack, createRoute, heightGrid, clamp, lerp } from './route.js';
import { createBridge } from './bridge.js';
import { SUN_DIR, V3 } from './util.js';
import { createStage, setSkyQuality } from './sky.js';
import { buildTerrain, loadGroundTextures } from './terrain.js';
import { buildRoad } from './road.js';
import { buildForests } from './vegetation.js';
import { buildBuildings } from './buildings.js';
import { buildRibbons } from './overlays.js';
import { buildHorizon } from './horizon.js';
import { createRider } from './rider.js';
import { createHud } from './hud.js';
import { QUALITY, QUALITY_LEVELS, normLevel, autoQuality } from './quality.js';
import { ROUTE_LIST, DEFAULT_ROUTE } from './catalog.js';

// One URL per pack so Parcel bundles each as its own file; a pack is fetched only when chosen.
const ROUTES = {
    'alpe-dhuez': new URL('./routes/alpe-dhuez.pack', import.meta.url),
    'mont-ventoux': new URL('./routes/mont-ventoux.pack', import.meta.url),
    'stelvio': new URL('./routes/stelvio.pack', import.meta.url),
    'palomar': new URL('./routes/palomar.pack', import.meta.url),
    'central-park': new URL('./routes/central-park.pack', import.meta.url),
    'prospect-park': new URL('./routes/prospect-park.pack', import.meta.url),
};
export const ROUTE_IDS = Object.keys(ROUTES);

// onRoute(id): the rider picked another route in the HUD. The caller destroys this world and mounts
// a new one (see index.js); the rider position keeps coming from Auuki's distance.
export async function mountWorld({ root, hud, settings, onSettings, onRoute = null, devSim = false, initialRoadFeel = false, initialDb = () => null }) {
    const routeId = ROUTES[settings.route] ? settings.route : DEFAULT_ROUTE;
    const url = ROUTES[routeId];
    const groundP = loadGroundTextures(null);   // decodes the ground photos while the pack downloads
    const res = await fetch(url);
    if (!res.ok) throw new Error(`route pack ${res.status}`);
    const pack = parsePack(await inflatePack(await res.arrayBuffer()));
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
    const { renderer, scene, camera, sun, sky, pixelRatio: pr0 } = createStage(root);
    let pixelRatio = pr0;
    const ground = await groundP;
    ground.albedo.anisotropy = ground.normal.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    // quality: settings.qualityMode is 'auto' or a pinned level; settings.quality is the level in use,
    // remembered so the next ride starts where the last one settled
    let qualityMode = ['auto', ...QUALITY_LEVELS].includes(settings.qualityMode) ? settings.qualityMode : 'auto';
    let level = qualityMode === 'auto' ? normLevel(settings.quality) : qualityMode;
    const ctx = { THREE, scene, renderer, camera, sun, routeId, route, pack, meta, near, far, groundAt, nearestRoad, ground, quality: QUALITY[level], qualityLevel: level, onQuality: [] };
    setSkyQuality(sky, level); ctx.onQuality.push(l => setSkyQuality(sky, l));

    // Yield between build stages so Auuki's trainer data, ERG writes and clock ticks are not held
    // up for the whole build (it can take seconds on a slow machine).
    const yieldToAuuki = () => new Promise(r => setTimeout(r, 0));
    buildTerrain(ctx); await yieldToAuuki();
    buildRoad(ctx); await yieldToAuuki();
    const forest = buildForests(ctx); await yieldToAuuki();
    const buildings = buildBuildings(ctx); await yieldToAuuki();
    buildRibbons(ctx); await yieldToAuuki();
    const horizon = buildHorizon(ctx);   // distant panorama, if the pack has one
    // the panorama reaches ~85 km (corners of a 120 km square); a 0.5 m near plane keeps depth
    // precision near the rider better than before (it is set by near, hardly by far)
    camera.near = 0.5; camera.far = horizon ? 95000 : camera.far; camera.updateProjectionMatrix();

    const riderApi = createRider(QUALITY[level].rider);
    const { group: rider, wheels, poseLegs } = riderApi;
    scene.add(rider);

    const ui = createHud({ hud, route, meta, settings, onSettings, routes: ROUTE_LIST.filter(r => ROUTES[r.id]), routeId });
    ui.onRoutePick(id => { if (id !== routeId && ROUTES[id]) onRoute?.(id); });

    // ── quality levels ──
    const auto = autoQuality();
    function setQuality(next, { remember = true } = {}) {
        level = normLevel(next); const q = QUALITY[level];
        ctx.quality = q; ctx.qualityLevel = level;
        riderApi.setShadow(q.riderShadow); riderApi.setQuality?.(q.rider);
        buildings.setQuality?.(q);
        if (sun.shadow.mapSize.x !== q.shadowMap) {
            sun.shadow.mapSize.set(q.shadowMap, q.shadowMap);
            if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
        }
        const prMax = Math.min(devicePixelRatio || 1, q.pixelRatio.max);
        const pr = clamp(pixelRatio, Math.min(q.pixelRatio.min, prMax, (devicePixelRatio || 1) * 0.75), prMax);
        if (pr !== pixelRatio) { pixelRatio = pr; stats.pixelRatio = pr; renderer.setPixelRatio(pr); resize(); }
        for (const fn of ctx.onQuality) { try { fn(level, q); } catch (e) { console.warn('[world] quality hook', e); } }
        ui.setQualityLabel(qualityMode === 'auto' ? `Auto (${q.label})` : q.label);
        if (remember) { settings.quality = level; onSettings({ quality: level }); }
        auto.reset();
    }
    ui.onQualityClick(() => {
        const modes = ['auto', ...QUALITY_LEVELS];
        qualityMode = modes[(modes.indexOf(qualityMode) + 1) % modes.length];
        settings.qualityMode = qualityMode; onSettings({ qualityMode });
        setQuality(qualityMode === 'auto' ? level : qualityMode);
    });
    // stats overlay: ?world-stats or the Stats button
    let statsOn = new URLSearchParams(location.search).has('world-stats') || !!settings.stats;
    ui.setStatsVisible(statsOn);
    ui.onStatsClick(() => { statsOn = !statsOn; ui.setStatsVisible(statsOn); onSettings({ stats: statsOn }); });

    // ── data source ──
    // Disabled until setActive(true): a world that finishes building after 3D was turned off must not
    // send grades.
    const bridge = createBridge({ route, gps: !!settings.gps, initialDb: initialDb(), enabled: false, roadFeel: initialRoadFeel });
    const setGps = on => { settings.gps = on; ui.setGpsPressed(on); bridge.setGps(on); onSettings({ gps: on }); };
    setGps(!!settings.gps);
    ui.onGpsClick(() => setGps(!settings.gps));
    // Free-ride road feel: ask Auuki for SIM (trainer follows the grade) and scale it by difficulty.
    const DIFFS = [0.5, 0.75, 1];
    bridge.setSimDifficulty(settings.simDifficulty ?? 1);
    ui.onSimClick(() => bridge.requestMode(bridge.roadFeel() ? 'erg' : 'sim'));
    ui.onDifficultyClick(() => {
        const next = DIFFS[(DIFFS.indexOf(settings.simDifficulty ?? 1) + 1) % DIFFS.length];
        settings.simDifficulty = next; bridge.setSimDifficulty(next); onSettings({ simDifficulty: next });
    });
    if (devSim) import('./devsim.js').then(m => m.startDevSim());

    // ── camera, resize, loop ──
    const camPos = new THREE.Vector3(), camLook = new THREE.Vector3(); let camInit = false, camSnap = false;
    function updateCamera(dt, p, fwd) {
        // chase framing keeps the rider in the upper half, clear of the Ride page's bottom panels
        const right = V3(fwd.z, 0, -fwd.x); let want, look = p.clone().add(V3(0, -0.6, 0)).addScaledVector(fwd, 5);
        const mode = ui.camera;
        if (mode === 'chase') want = p.clone().addScaledVector(fwd, -6.5).add(V3(0, 2.7, 0));
        else if (mode === 'side') want = p.clone().addScaledVector(right, -5.5).addScaledVector(fwd, 1.5).add(V3(0, 1.5, 0));
        else if (mode === 'high') { want = p.clone().addScaledVector(fwd, -30).add(V3(0, 24, 0)); look = p.clone().addScaledVector(fwd, 12); }
        else { want = p.clone().add(V3(0, 1.62, 0)).addScaledVector(fwd, 0.25); look = p.clone().add(V3(0, 1.3, 0)).addScaledVector(fwd, 20); }
        if (viewPano) { want = p.clone().add(V3(0, viewPano, 0)); look = want.clone().addScaledVector(fwd, 1000).add(V3(0, -20, 0)); }   // diagnostics
        const floor = groundAt(want.x, want.z) + 1.4; if (want.y < floor) want.y = floor;
        if (!camInit || camPos.distanceTo(want) > 60) { camPos.copy(want); camLook.copy(look); camInit = true; }   // first frame or a jump
        const k = mode === 'rider' || camSnap ? 1 : 1 - Math.exp(-dt * 3.2);
        camPos.lerp(want, k); camLook.lerp(look, mode === 'rider' || camSnap ? 1 : 1 - Math.exp(-dt * 6));
        const f2 = groundAt(camPos.x, camPos.z) + 1.1; if (camPos.y < f2) camPos.y = f2;
        camera.position.copy(camPos); camera.lookAt(camLook);
    }
    function resize() {
        const w = root.clientWidth || innerWidth, h = root.clientHeight || innerHeight;
        renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
    }
    const ro = new ResizeObserver(resize); ro.observe(root); resize();

    let active = false, raf = 0, last = 0, frames = 0, fpsT = 0, lean = 0, crank = 0, smoothSpeed = 0, onRide = true;
    const stats = { fps: 0, pixelRatio, frameMs: 0, cpuMs: 0 };
    let statsT = 0;
    setQuality(level, { remember: false });   // apply the starting level to every module
    const onPage = e => { onRide = (e.detail?.data?.page ?? 'home') === 'home'; };
    addEventListener('db:page', onPage);
    function frame(now) {
        raf = requestAnimationFrame(frame);
        if (!onRide || document.hidden) { last = now; frames = 0; fpsT = 0; return; }   // paused time is not slow frames
        const rawMs = last ? now - last : 16.7, dt = Math.min(0.1, rawMs / 1000); last = now;
        const t0 = performance.now();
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
        riderApi.update(dt, { speed: smoothSpeed, cadence: st.cadence, power: st.power, powerTarget: st.powerTarget, grade: st.grade, lean, running: st.running });
        rider.visible = ui.camera !== 'rider';
        sun.position.copy(p).addScaledVector(SUN_DIR, 400); sun.target.position.copy(p);
        updateCamera(dt, p, viewBearing === null ? fwd : V3(Math.sin(viewBearing), 0, -Math.cos(viewBearing)));
        forest.update(camera, dt);
        renderer.render(scene, camera);
        stats.frameMs += (rawMs - stats.frameMs) * 0.1; stats.cpuMs += (performance.now() - t0 - stats.cpuMs) * 0.1;
        if (statsOn && now - statsT > 500) {
            statsT = now; const r = renderer.info.render;
            ui.setStats(`${(1000 / Math.max(1, stats.frameMs)).toFixed(0)} fps  ${stats.frameMs.toFixed(1)} ms (cpu ${stats.cpuMs.toFixed(1)})\n`
                + `pixel ratio ${pixelRatio.toFixed(2)}\nquality ${QUALITY[level].label}${qualityMode === 'auto' ? ' (auto)' : ''}\n`
                + `${r.calls} calls  ${(r.triangles / 1000).toFixed(0)}k tris`);
        }

        if (frames % 6 === 0) ui.update(st, s);
        if (frames % 10 === 0) ui.drawProfile(s);

        frames++;
        if (!fpsT) fpsT = now;
        if (now - fpsT > 2500) {   // adaptive resolution: hold ~60 fps on integrated graphics
            const secs = (now - fpsT) / 1000;
            stats.fps = frames / secs; frames = 0; fpsT = now;
            const q = QUALITY[level], prMax = Math.min(devicePixelRatio || 1, q.pixelRatio.max), prMin = Math.min(q.pixelRatio.min, prMax, (devicePixelRatio || 1) * 0.75);   // non-Retina screens may go below 1
            const target = stats.fps < 45 ? Math.max(prMin, pixelRatio - 0.25) : stats.fps > 58 ? Math.min(prMax, pixelRatio + 0.125) : pixelRatio;
            // quality steps only in Auto, and only once the resolution has no room left (see quality.js)
            const step = qualityMode === 'auto' ? auto.sample(stats.fps, secs, pixelRatio <= prMin + 1e-3, pixelRatio >= prMax - 1e-3, QUALITY_LEVELS.indexOf(level)) : 0;
            if (step) setQuality(QUALITY_LEVELS[QUALITY_LEVELS.indexOf(level) - step]);
            else if (target !== pixelRatio) { pixelRatio = target; stats.pixelRatio = target; renderer.setPixelRatio(target); resize(); }
        }
    }

    let destroyed = false, viewBearing = null, viewPano = 0;   // diagnostics: point the camera at a compass bearing
    const api = {
        stats, route, bridge, buildings, routeId, horizon,
        setActive(on) {
            if (destroyed || on === active) return;
            active = on; bridge.setEnabled(on);
            if (on) { last = 0; raf = requestAnimationFrame(frame); }
            else cancelAnimationFrame(raf);
        },
        info() { return { triangles: renderer.info.render.triangles, calls: renderer.info.render.calls, fps: stats.fps, pixelRatio: stats.pixelRatio, quality: level, qualityMode }; },
        // screenshots/diagnostics: aim the camera at a compass bearing in degrees (null = follow the road)
        // and optionally lift it `pano` metres above the rider, looking level (a panorama check)
        setViewBearing(deg, pano = 0) { viewBearing = deg === null || deg === undefined ? null : deg * Math.PI / 180; viewPano = viewBearing === null ? 0 : +pano || 0; },
        // screenshots at software-WebGL frame rates: the camera follows without smoothing
        setCameraSnap(on) { camSnap = !!on; },
        // pins a level ('high' | 'medium' | 'low'), or 'auto' to let the frame rate choose again
        setQuality(l) {
            qualityMode = l === 'auto' ? 'auto' : normLevel(l); settings.qualityMode = qualityMode; onSettings({ qualityMode });
            setQuality(qualityMode === 'auto' ? level : qualityMode);
        },
        // Frees everything this world holds: frame loop, listeners, GPU resources and the canvas.
        // Auuki's state is untouched (no grade reset), so a route change mid-ride is seamless.
        destroy() {
            if (destroyed) return;
            destroyed = true; active = false;
            cancelAnimationFrame(raf);
            removeEventListener('db:page', onPage);
            ro.disconnect();
            bridge.destroy();
            disposeScene(scene);
            if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
            renderer.renderLists.dispose();
            renderer.dispose();
            renderer.forceContextLoss();   // browsers cap live WebGL contexts; give this one back now
            renderer.domElement.remove();
            hud.innerHTML = '';
            if (window.__cathillWorld === api) window.__cathillWorld = null;
        },
    };
    window.__cathillWorld = api;   // for diagnostics and the end-to-end test
    return api;
}

// Disposes every geometry, material and texture reachable from the scene (including textures held
// in shader uniforms). Render-target textures go with the WebGL context.
function disposeScene(scene) {
    const textures = new Set(), materials = new Set();
    const addTex = v => { if (v?.isTexture) textures.add(v); else if (Array.isArray(v)) v.forEach(addTex); };
    scene.traverse(o => {
        o.geometry?.dispose?.();
        for (const m of [].concat(o.material || [])) materials.add(m);
        if (o.isInstancedMesh) o.dispose?.();
    });
    for (const m of materials) {
        for (const v of Object.values(m)) addTex(v);
        for (const u of Object.values(m.uniforms || {})) addTex(u?.value);
        m.dispose();
    }
    for (const t of textures) t.dispose();
    if (scene.background?.isTexture) scene.background.dispose();
    if (scene.environment?.isTexture) scene.environment.dispose();
}
