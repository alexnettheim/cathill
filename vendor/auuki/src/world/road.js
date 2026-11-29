// CATHILL World: the climbed road and its furniture (shoulders, skirts, guard rails, delineator
// posts, kilometre stones, hairpin panels, start/finish arches).

import * as THREE from 'three';
import { clamp } from './route.js';
import { ROAD_HALF, srgb, canvasTexture } from './util.js';
import { routePalette } from './catalog.js';

const SETS = {
    asphalt: { albedo: new URL('./assets/textures/asphalt/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/asphalt/normal.jpg', import.meta.url) },
    gravel_edge: { albedo: new URL('./assets/textures/gravel_edge/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/gravel_edge/normal.jpg', import.meta.url) },
};
function loadSet(name, aniso) {
    const L = new THREE.TextureLoader(), out = {};
    for (const k of ['albedo', 'normal']) {
        const t = L.load(SETS[name][k].href);
        t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = aniso;
        if (k === 'albedo') t.colorSpace = THREE.SRGBColorSpace;
        out[k] = t;
    }
    return out;
}
// Shared by the climbed road and the side-road ribbons (overlays.js), loaded once per renderer.
const surfaceCache = new WeakMap();
export function roadSurfaces(renderer) {
    if (!surfaceCache.has(renderer)) {
        const aniso = Math.min(4, renderer.capabilities.getMaxAnisotropy());
        surfaceCache.set(renderer, { asphalt: loadSet('asphalt', aniso), gravel: loadSet('gravel_edge', aniso) });
    }
    return surfaceCache.get(renderer);
}

// Breaks the 4 m tile repeat of a map/normalMap material whose uv.y runs along the strip in tiles:
// a second sample rotated 180° and rescaled along v is cross-faded in by low-frequency noise along
// the strip, so stains fade in and out instead of repeating. Strips map u into [ASPHALT_U0, ASPHALT_U1],
// which leaves out the photo's long crack (columns ~0.06–0.20) in both samples.
export const ASPHALT_U0 = 0.20, ASPHALT_U1 = 1.06;
// Quality for the road-surface materials: Low takes one asphalt sample and drops the normal maps
// (no derivative tangent frame); Medium and High keep both. Recompiles only on a level change.
export function surfaceQuality(mats, level) {
    const low = level === 'low';
    for (const m of mats) {
        if (!m.userData.normalMap) m.userData.normalMap = m.normalMap;
        const nm = low ? null : m.userData.normalMap;
        const was = !!(m.defines && m.defines.UNTILE_OFF);
        if (was === low && m.normalMap === nm) continue;
        m.defines = { ...(m.defines || {}) };
        if (low) m.defines.UNTILE_OFF = '1'; else delete m.defines.UNTILE_OFF;
        m.normalMap = nm; m.needsUpdate = true;
    }
}

export function untile(sh) {
    sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
float untileHash(float n) { return fract(sin(n * 127.1) * 43758.5453); }
float untileNoise(float x) { float i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(untileHash(i), untileHash(i + 1.0), f); }`)
        .replace('#include <map_fragment>', `
float untileMix = 0.0; vec2 untileUv = vec2(0.0);
#ifdef USE_MAP
    untileMix = smoothstep(0.25, 0.75, untileNoise(vMapUv.y * 0.31 + 3.7) * 0.7 + untileNoise(vMapUv.y * 1.13) * 0.3);
    untileUv = vec2(1.26 - vMapUv.x, 0.57 - vMapUv.y * 0.77);   // u mirrored about the strip centre
  #ifdef UNTILE_OFF
    diffuseColor *= texture2D(map, vMapUv);   // Low: one sample
  #else
    diffuseColor *= mix(texture2D(map, vMapUv), texture2D(map, untileUv), untileMix);
  #endif
#endif`)
        .replace('#include <normal_fragment_maps>', `
#ifdef USE_NORMALMAP_TANGENTSPACE
    vec3 mapN = texture2D(normalMap, vNormalMapUv).xyz * 2.0 - 1.0;
  #ifndef UNTILE_OFF
    vec3 mapN2 = texture2D(normalMap, untileUv).xyz * 2.0 - 1.0; mapN2.xy = -mapN2.xy;   // 180° turn
    mapN = normalize(mix(mapN, mapN2, untileMix));
  #endif
    mapN.xy *= normalScale;
    normal = normalize(tbn * mapN);
#endif`);
}

export function buildRoad({ scene, renderer, route, meta, routeId, groundAt, qualityLevel, onQuality }) {
    // flat urban drives (palette.urbanRoad): road almost flush with the lawns, a narrow concrete kerb
    // instead of a gravel shoulder, a shallow skirt, and no Alpine delineator posts or km stones
    const urban = !!routePalette(meta, routeId)?.urbanRoad;
    const LIFT = urban ? 0.04 : 0.06, SH_W = urban ? 0.3 : 0.9, SH_DROP = urban ? 0.03 : 0.12, SK_W = urban ? 0.7 : 1.6, SK_DROP = urban ? 0.6 : 4;
    const { X, Z, Y, TX, TZ, K, STEP, N, L } = route;

    // ── road ribbon, gravel shoulders and skirts ──
    // CC0 asphalt (u across the crack-free part of the photo, v along with a 5.5 m repeat) with the paint drawn in the shader; gravel on the
    // shoulders and skirts. aRoad = (metres from the centre line, metres along the road).
    const { asphalt, gravel } = roadSurfaces(renderer);
    const roadMat = new THREE.MeshLambertMaterial({ map: asphalt.albedo, normalMap: asphalt.normal, normalScale: new THREE.Vector2(0.6, 0.6), polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    roadMat.onBeforeCompile = sh => {
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nattribute vec2 aRoad;\nvarying vec2 vRoad;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoad = aRoad;');
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', '#include <common>\nvarying vec2 vRoad;')
            .replace('#include <map_fragment>', `#include <map_fragment>
float rx = abs(vRoad.x);
float aaX = fwidth(vRoad.x) * 0.75 + 0.004, aaY = fwidth(vRoad.y) * 0.75 + 0.004;
float edge = smoothstep(${(ROAD_HALF - 0.42).toFixed(2)} - aaX, ${(ROAD_HALF - 0.42).toFixed(2)} + aaX, rx) * (1.0 - smoothstep(${(ROAD_HALF - 0.27).toFixed(2)} - aaX, ${(ROAD_HALF - 0.27).toFixed(2)} + aaX, rx));
float dashY = mod(vRoad.y, 13.0);
float dash = (1.0 - smoothstep(0.06 - aaX, 0.06 + aaX, rx)) * smoothstep(0.0, aaY, dashY) * (1.0 - smoothstep(3.0 - aaY, 3.0 + aaY, dashY));
float paint = max(edge, dash);
// darker, smoother wheel tracks where cars run
float track = exp(-pow((rx - 1.55) / 0.45, 2.0));
diffuseColor.rgb *= 1.0 - 0.10 * track;
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.80, 0.80, 0.76) * (0.85 + 0.3 * diffuseColor.g), paint * 0.92);`);
        untile(sh);   // after the paint code is placed behind the map chunk it replaces
    };
    const shoulderMat = new THREE.MeshLambertMaterial({ map: gravel.albedo, normalMap: gravel.normal, color: srgb(urban ? 0xf2f0ea : 0xc8c2b6), side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const skirtMat = new THREE.MeshLambertMaterial({ map: gravel.albedo, color: srgb(0xa49a88), side: THREE.DoubleSide });
    surfaceQuality([roadMat, shoulderMat], qualityLevel);
    onQuality?.push(l => surfaceQuality([roadMat, shoulderMat], l));
    {
        const SX = new Float32Array(N), SZ = new Float32Array(N), KS = new Float32Array(N), W = 5;
        for (let i = 0; i < N; i++) {
            let sx = 0, sz = 0; for (let j = Math.max(0, i - W); j <= Math.min(N - 1, i + W); j++) { sx += TX[j]; sz += TZ[j]; }
            const l = Math.hypot(sx, sz) || 1; SX[i] = sx / l; SZ[i] = sz / l;
        }
        for (let i = 0; i < N; i++) {   // signed curvature of the smoothed tangents, same sign convention as K
            const a = Math.max(0, i - 3), b = Math.min(N - 1, i + 3);
            let d = Math.atan2(SX[b], SZ[b]) - Math.atan2(SX[a], SZ[a]);
            d = d > Math.PI ? d - 2 * Math.PI : d < -Math.PI ? d + 2 * Math.PI : d;
            KS[i] = d / ((b - a) * STEP || 1);
        }
        const pos = [], uv = [], rd = [], idx = [], sPos = [], sIdx = [], skirt = [], kIdx = [], sUv = [], kUv = [];
        for (let i = 0; i < N; i++) {
            // strips are offset along a smoothed normal (the 2 m route samples have kinks up to 30°,
            // whose inner corners would fold the ribbon into a sawtooth notch), and on the inside of
            // tight bends every offset is clamped to 85 % of the smoothed radius
            const rx = -SZ[i], rz = SX[i], y = Y[i] + LIFT;
            let kMax = 0; for (let j = Math.max(0, i - 3); j <= Math.min(N - 1, i + 3); j++) kMax = Math.max(kMax, Math.abs(KS[j]));
            const lims = [-1, 1].map(sd => {
                const inside = Math.sign(KS[i]) === sd && kMax > 1e-4;
                return o => inside ? Math.max(2.4, Math.min(o, 0.85 / kMax)) : o;
            });
            const hl = lims[0](ROAD_HALF), hr = lims[1](ROAD_HALF);
            pos.push(X[i] - rx * hl, y, Z[i] - rz * hl, X[i] + rx * hr, y, Z[i] + rz * hr);
            uv.push(ASPHALT_U0, i * STEP / 5.5, ASPHALT_U1, i * STEP / 5.5); rd.push(-ROAD_HALF, i * STEP, ROAD_HALF, i * STEP);
            for (const sd of [-1, 1]) {   // gravel shoulder, then a skirt down to the ground
                const lim = lims[(sd + 1) / 2], h = sd < 0 ? hl : hr;
                const o1 = Math.max(lim(ROAD_HALF + SH_W), h + 0.05) - h, o2 = Math.max(lim(ROAD_HALF + SK_W), h + 0.1) - h;
                const ex = X[i] + rx * h * sd, ez = Z[i] + rz * h * sd;
                sPos.push(ex, y - 0.01, ez, ex + rx * sd * o1, y - SH_DROP, ez + rz * sd * o1);
                skirt.push(ex + rx * sd * o1, y - SH_DROP, ez + rz * sd * o1, ex + rx * sd * o2, y - SK_DROP, ez + rz * sd * o2);
                const v = i * STEP / 3;
                sUv.push(0, v, 0.3, v); kUv.push(0, v, 1.3, v);
            }
            if (i) {
                const a = (i - 1) * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
                const b = (i - 1) * 4;
                for (const arr of [sIdx, kIdx]) arr.push(b, b + 4, b + 1, b + 1, b + 4, b + 5, b + 2, b + 3, b + 6, b + 3, b + 7, b + 6);
            }
        }
        const mk = (p, ix, mat, uvs, road) => {
            const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
            if (uvs) g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
            if (road) g.setAttribute('aRoad', new THREE.Float32BufferAttribute(road, 2));
            g.setIndex(ix); g.computeVertexNormals();
            const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m); return m;
        };
        mk(pos, idx, roadMat, uv, rd);
        mk(sPos, sIdx, shoulderMat, sUv);
        mk(skirt, kIdx, skirtMat, kUv);
    }

    // ── roadside furniture: guard rails where the ground falls away, posts, km markers, hairpin signs ──
    const m4 = new THREE.Matrix4();
    const railSegs = [], railPosts = [], bornes = [];
    const hairpinNear = new Uint8Array(N);
    for (const h of route.hairpins) for (let k = -14; k <= 14; k++) hairpinNear[clamp(h + k, 0, N - 1)] = 1;
    for (const sd of [-1, 1]) {
        let run = null;
        for (let i = 0; i < N; i += 2) {
            const rx = -TZ[i] * sd, rz = TX[i] * sd, off = ROAD_HALF + 1.1;
            const drop = Y[i] - groundAt(X[i] + rx * (off + 4), Z[i] + rz * (off + 4));
            const outside = hairpinNear[i] && Math.sign(K[i]) === -sd;
            const need = drop > 2.5 || outside;
            if (need) { if (!run) run = []; run.push(i); } else if (run) { if (run.length > 3) railSegs.push({ sd, idx: run }); run = null; }
        }
        if (run && run.length > 3) railSegs.push({ sd, idx: run });
    }
    const railP = [], railI = [];
    for (const seg of railSegs) {
        const base0 = railP.length / 3;
        seg.idx.forEach((i, k) => {
            const rx = -TZ[i] * seg.sd, rz = TX[i] * seg.sd, off = ROAD_HALF + 1.0, x = X[i] + rx * off, z = Z[i] + rz * off, y = Y[i];
            railP.push(x, y + 0.48, z, x, y + 0.80, z);
            if (k) { const a = base0 + (k - 1) * 2; railI.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
            if (k % 2 === 0) railPosts.push([x, y, z]);
        });
    }
    if (railP.length) {
        const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(railP, 3)); g.setIndex(railI); g.computeVertexNormals();
        const rail = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: srgb(0xb9bec4), metalness: 0.7, roughness: 0.35, side: THREE.DoubleSide }));
        rail.castShadow = true; rail.receiveShadow = true; scene.add(rail);
        const pg = new THREE.BoxGeometry(0.1, 0.8, 0.1); pg.translate(0, 0.4, 0);
        const pm = new THREE.InstancedMesh(pg, new THREE.MeshLambertMaterial({ color: srgb(0x8f959b) }), railPosts.length);
        railPosts.forEach((p, k) => { m4.makeTranslation(p[0], p[1], p[2]); pm.setMatrixAt(k, m4); });
        scene.add(pm);
    }
    for (let s = 25; s < (urban ? 0 : L); s += 50) {   // white delineator posts with a red band, alternating sides
        const i = Math.round(s / STEP), sd = (Math.round(s / 50) % 2) ? 1 : -1;
        bornes.push([X[i] - TZ[i] * (ROAD_HALF + 1.3) * sd, Y[i], Z[i] + TX[i] * (ROAD_HALF + 1.3) * sd]);
    }
    const bg = new THREE.BoxGeometry(0.16, 1.0, 0.16); bg.translate(0, 0.5, 0);
    const bm = new THREE.InstancedMesh(bg, new THREE.MeshLambertMaterial({ color: srgb(0xf2f2f2) }), bornes.length);
    const cap = new THREE.InstancedMesh(new THREE.BoxGeometry(0.17, 0.18, 0.17), new THREE.MeshLambertMaterial({ color: srgb(0xd8262c) }), bornes.length);
    bornes.forEach((p, k) => { m4.makeTranslation(p[0], p[1] + 0.02, p[2]); bm.setMatrixAt(k, m4); m4.makeTranslation(p[0], p[1] + 0.86, p[2]); cap.setMatrixAt(k, m4); });
    scene.add(bm, cap);

    // kilometre stones: distance to the summit and the average grade of the next km
    for (let s = 1000; s < (urban ? 0 : L - 300); s += 1000) {
        const i = Math.round(s / STEP), sd = 1;
        const toTop = (L - s) / 1000, g = (route.elevationAt(Math.min(L, s + 1000)) - route.elevationAt(s)) / Math.min(1000, L - s) * 100;
        const tex = canvasTexture(128, 192, (c, w, h) => {
            c.fillStyle = '#f4f2ec'; c.fillRect(0, 0, w, h);
            c.fillStyle = '#f2c230'; c.fillRect(0, 0, w, 56);
            c.fillStyle = '#1b2430'; c.textAlign = 'center'; c.textBaseline = 'middle';
            c.font = 'bold 30px Roboto, sans-serif'; c.fillText(meta.finish?.name ? 'SOMMET' : 'TOP', w / 2, 30);
            c.font = 'bold 54px Roboto, sans-serif'; c.fillText(toTop.toFixed(0), w / 2, 96);
            c.font = 'bold 22px Roboto, sans-serif'; c.fillText('km', w / 2, 132);
            c.font = 'bold 24px Roboto, sans-serif'; c.fillText(`${g.toFixed(1)} %`, w / 2, 168);
        });
        const stone = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.95, 0.22), [
            new THREE.MeshLambertMaterial({ color: 0xf4f2ec }), new THREE.MeshLambertMaterial({ color: 0xf4f2ec }),
            new THREE.MeshLambertMaterial({ color: 0xf2c230 }), new THREE.MeshLambertMaterial({ color: 0xf4f2ec }),
            new THREE.MeshLambertMaterial({ map: tex }), new THREE.MeshLambertMaterial({ map: tex }),
        ]);
        stone.position.set(X[i] - TZ[i] * (ROAD_HALF + 1.4) * sd, Y[i] + 0.47, Z[i] + TX[i] * (ROAD_HALF + 1.4) * sd);
        stone.rotation.y = route.heading(i) + Math.PI / 2; stone.castShadow = true; scene.add(stone);
    }

    // hairpin panels, numbered down to 1 at the top like the real climb, with altitude
    route.hairpins.forEach((hi, k) => {
        const num = route.hairpins.length - k, sd = K[hi] > 0 ? -1 : 1, q = clamp(hi - 10, 0, N - 1);
        const tex = canvasTexture(192, 128, (c, w, h) => {
            c.fillStyle = '#fff'; c.fillRect(0, 0, w, h); c.strokeStyle = '#c8102e'; c.lineWidth = 10; c.strokeRect(5, 5, w - 10, h - 10);
            c.fillStyle = '#13284b'; c.textAlign = 'center'; c.textBaseline = 'middle';
            c.font = 'bold 62px Roboto, sans-serif'; c.fillText(String(num), w / 2, 54);
            c.font = 'bold 22px Roboto, sans-serif'; c.fillText(`${Math.round(Y[hi])} m`, w / 2, 102);
        });
        const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.0), new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }));
        const x = X[q] - TZ[q] * (ROAD_HALF + 2.0) * sd, z = Z[q] + TX[q] * (ROAD_HALF + 2.0) * sd;
        sign.position.set(x, Y[q] + 2.1, z); sign.rotation.y = route.heading(q) + Math.PI; scene.add(sign);
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 2.2, 6), new THREE.MeshLambertMaterial({ color: 0x8a8f94 }));
        pole.position.set(x, Y[q] + 1.1, z); scene.add(pole);
    });

    // start and finish banners
    for (const [s, label] of [[12, meta.route.start?.name || 'Start'], [L - 6, meta.route.finish?.name || 'Finish']]) {
        const i = clamp(Math.round(s / STEP), 0, N - 1), w = ROAD_HALF * 2 + 2.4;
        const tex = canvasTexture(512, 64, (c, cw, chh) => {
            c.fillStyle = '#ff6a2b'; c.fillRect(0, 0, cw, chh); c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle';
            c.font = 'bold 40px Roboto, sans-serif'; c.fillText(label.toUpperCase(), cw / 2, chh / 2 + 2);
        });
        const arch = new THREE.Group();
        const banner = new THREE.Mesh(new THREE.PlaneGeometry(w, 1.0), new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }));
        banner.position.y = 4.6; arch.add(banner);
        for (const sd of [-1, 1]) { const p = new THREE.Mesh(new THREE.BoxGeometry(0.3, 5.1, 0.3), new THREE.MeshLambertMaterial({ color: 0x20262e })); p.position.set(sd * w / 2, 2.55, 0); p.castShadow = true; arch.add(p); }
        arch.position.set(X[i], Y[i], Z[i]); arch.rotation.y = route.heading(i) + Math.PI; scene.add(arch);
    }
}
