// CATHILL World: terrain. A coarse backdrop grid plus a detailed corridor split into LOD chunks,
// shaded by a textured splatting material: CC0 ground photos (grass, forest floor, scree, snow,
// gravel, rock) chosen per fragment from the landcover weights plus slope and altitude rules,
// sampled at two scales against tiling, with distance-faded normal maps, biplanar rock on steep
// faces, and per-vertex sky visibility and terrain sun shadow precomputed from the height grid.

import * as THREE from 'three';
import { clamp, lerp } from './route.js';
import { hash2, SUN_DIR } from './util.js';
import { routePalette } from './catalog.js';
import { WORLD_TIME } from './sky.js';

// ───────────────────────── textures ─────────────────────────
let detailCache = null;
export function sharedDetailTexture() { return detailCache || (detailCache = detailTexture()); }

// Cheap water: rippled normal from two drifting detail-noise lookups, sky-coloured Fresnel sheen
// and a sun glint, added after lighting. Shared by the terrain's water class and river ribbons.
export const WATER_GLSL = `
vec3 waterShade(vec3 lit, vec3 P, float t, sampler2D det, float amount, float foam) {
#ifdef WATER_CHEAP
    vec2 n1 = vec2(0.5), n2 = vec2(0.5);   // Low: flat water, no ripple lookups
#else
    vec2 n1 = texture2D(det, P.xz / 37.0 + vec2(t * 0.011, t * 0.006)).rg;
    vec2 n2 = texture2D(det, P.xz / 9.0 - vec2(t * 0.019, -t * 0.014)).gb;
#endif
    vec2 g = (n1 - 0.5) * 0.30 + (n2 - 0.5) * 0.22;
    vec3 n = normalize(vec3(g.x, 1.0, g.y));
    vec3 V = normalize(cameraPosition - P);
    float fres = 0.04 + 0.96 * pow(1.0 - max(dot(n, V), 0.0), 5.0);
    vec3 R = reflect(-V, n);
    float glint = pow(max(dot(R, vec3(${SUN_DIR.x.toFixed(4)}, ${SUN_DIR.y.toFixed(4)}, ${SUN_DIR.z.toFixed(4)})), 0.0), 180.0) * 5.0;
    vec3 c = mix(lit, vec3(0.50, 0.66, 0.90), fres * 0.85) + glint * vec3(1.0, 0.95, 0.85);
    c = mix(c, vec3(0.80, 0.84, 0.86), foam * (0.55 + 0.45 * n2.x));
    return mix(lit, c, amount);
}`;

export function detailTexture() {    // tileable value noise at three frequencies (r, g, b)
    const N = 256, data = new Uint8Array(N * N * 4);
    const tile = (x, y, f) => {   // periodic value noise
        const xi = Math.floor(x), yi = Math.floor(y), u = x - xi, v = y - yi, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v);
        const h = (i, j) => hash2(((i % f) + f) % f, ((j % f) + f) % f + f * 31);
        return lerp(lerp(h(xi, yi), h(xi + 1, yi), a), lerp(h(xi, yi + 1), h(xi + 1, yi + 1), a), b);
    };
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const o = (y * N + x) * 4;
        const f = (fr, oct) => { let s = 0, w = 0, amp = 1; for (let k = 0; k < oct; k++) { s += tile(x / N * fr * 2 ** k, y / N * fr * 2 ** k, fr * 2 ** k) * amp; w += amp; amp *= 0.5; } return s / w; };
        data[o] = f(4, 4) * 255; data[o + 1] = f(8, 3) * 255; data[o + 2] = f(32, 2) * 255; data[o + 3] = 255;
    }
    const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true; t.needsUpdate = true;
    return t;
}

// Ground photo sets, in texture-array layer order. Layers 0..4 are top-down "base" ground; layer 5
// (rock) is only drawn with side projections on steep faces.
const GROUND = [
    { name: 'grass', albedo: new URL('./assets/textures/grass/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/grass/normal.jpg', import.meta.url), arm: new URL('./assets/textures/grass/arm.jpg', import.meta.url) },
    { name: 'forest_floor', albedo: new URL('./assets/textures/forest_floor/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/forest_floor/normal.jpg', import.meta.url), arm: new URL('./assets/textures/forest_floor/arm.jpg', import.meta.url) },
    { name: 'scree', albedo: new URL('./assets/textures/scree/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/scree/normal.jpg', import.meta.url), arm: new URL('./assets/textures/scree/arm.jpg', import.meta.url) },
    { name: 'snow', albedo: new URL('./assets/textures/snow/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/snow/normal.jpg', import.meta.url), arm: new URL('./assets/textures/snow/arm.jpg', import.meta.url) },
    { name: 'gravel_edge', albedo: new URL('./assets/textures/gravel_edge/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/gravel_edge/normal.jpg', import.meta.url), arm: new URL('./assets/textures/gravel_edge/arm.jpg', import.meta.url) },
    { name: 'rock', albedo: new URL('./assets/textures/rock/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/rock/normal.jpg', import.meta.url), arm: new URL('./assets/textures/rock/arm.jpg', import.meta.url) },
    // layer 6: retaining walls on the cut/fill faces next to the road (512 px source, upsampled)
    { name: 'stone_wall', albedo: new URL('./assets/textures/stone_wall/albedo.jpg', import.meta.url), normal: new URL('./assets/textures/stone_wall/normal.jpg', import.meta.url), arm: new URL('./assets/textures/stone_wall/arm.jpg', import.meta.url) },
];
const TEX = 1024;

async function decode(url) {   // JPEG → RGBA bytes at TEX×TEX (no colour management, rows top-down)
    const blob = await (await fetch(url)).blob();
    const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none', resizeWidth: TEX, resizeHeight: TEX, resizeQuality: 'high' });
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(TEX, TEX) : Object.assign(document.createElement('canvas'), { width: TEX, height: TEX });
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0); bmp.close?.();
    return g.getImageData(0, 0, TEX, TEX).data;
}

// Two RGBA texture arrays: albedo (sRGB rgb + ambient occlusion in alpha, which doubles as the
// height used for height-blending) and normal (linear xy, roughness in z). 2 × 6 layers × 1024²
// with mipmaps ≈ 64 MB of GPU memory.
export async function loadGroundTextures(renderer) {
    const L = GROUND.length, px = TEX * TEX * 4;
    const alb = new Uint8Array(px * L), nor = new Uint8Array(px * L);
    await Promise.all(GROUND.map(async (s, k) => {
        const [a, n, m] = await Promise.all([decode(s.albedo), decode(s.normal), decode(s.arm)]);
        const o = k * px;
        for (let i = 0; i < px; i += 4) {
            alb[o + i] = a[i]; alb[o + i + 1] = a[i + 1]; alb[o + i + 2] = a[i + 2]; alb[o + i + 3] = m[i];
            nor[o + i] = n[i]; nor[o + i + 1] = n[i + 1]; nor[o + i + 2] = m[i + 1]; nor[o + i + 3] = 255;
        }
    }));
    const aniso = Math.min(8, renderer?.capabilities?.getMaxAnisotropy?.() || 1);
    const mk = (data, srgbSpace) => {
        const t = new THREE.DataArrayTexture(data, TEX, TEX, L);
        t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
        t.generateMipmaps = true; t.anisotropy = aniso;
        if (srgbSpace) t.colorSpace = THREE.SRGBColorSpace;
        t.needsUpdate = true;
        return t;
    };
    return { albedo: mk(alb, true), normal: mk(nor, false) };
}

// Landcover classes → two RGBA weight textures (8 classes), softened so borders blend.
export function landcoverTextures(lc, nx, nz) {
    const a = new Uint8Array(nx * nz * 4), b = new Uint8Array(nx * nz * 4);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
        const w = new Float32Array(8);
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
            const c = lc[clamp(j + dj, 0, nz - 1) * nx + clamp(i + di, 0, nx - 1)];
            w[c] += (di || dj) ? 1 : 4;
        }
        const o = (j * nx + i) * 4;
        for (let k = 0; k < 4; k++) { a[o + k] = w[k] / 12 * 255; b[o + k] = w[k + 4] / 12 * 255; }
    }
    return [a, b].map(d => {
        const t = new THREE.DataTexture(d, nx, nz, THREE.RGBAFormat);
        t.magFilter = t.minFilter = THREE.LinearFilter; t.needsUpdate = true;
        return t;
    });
}

// ───────────────────────── sky visibility and terrain sun shadow ─────────────────────────
// For every grid vertex: the fraction of sky not hidden by the surrounding horizon (8 directions,
// out to `reach` metres) and whether ridges block the sun. hAt(x, z) is the full height field
// (corridor plus backdrop), so valley walls kilometres away still darken the valley floor.
const SUN_H = Math.hypot(SUN_DIR.x, SUN_DIR.z), SUN_TAN = SUN_DIR.y / SUN_H;
const SUN_DX = SUN_DIR.x / SUN_H, SUN_DZ = SUN_DIR.z / SUN_H;
export function horizonLight(G, hAt, reach) {
    const n = G.nx * G.nz, out = new Float32Array(n * 2);
    const dirs = [];
    for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4 + 0.2; dirs.push([Math.cos(a), Math.sin(a)]); }
    const steps = []; for (let d = G.sp; d <= reach; d *= 2) steps.push(d);
    const sunSteps = []; for (let d = G.sp; d <= reach; d *= 1.45) sunSteps.push(d);
    // samples inside the grid read it directly; further out fall back to hAt
    const local = (x, z) => {
        const fx = (x - G.x0) / G.sp, fz = (z - G.z0) / G.sp;
        if (fx < 0 || fz < 0 || fx > G.nx - 1.001 || fz > G.nz - 1.001) return hAt(x, z);
        const i = fx | 0, j = fz | 0, u = fx - i, v = fz - j, a = j * G.nx + i, h = G.h;
        return (h[a] * (1 - u) + h[a + 1] * u) * (1 - v) + (h[a + G.nx] * (1 - u) + h[a + G.nx + 1] * u) * v;
    };
    for (let j = 0; j < G.nz; j++) for (let i = 0; i < G.nx; i++) {
        const q = j * G.nx + i, x = G.x0 + i * G.sp, z = G.z0 + j * G.sp, h0 = G.h[q] + 1.5;
        let occ = 0;
        for (const [dx, dz] of dirs) {
            let m = 0;
            for (const d of steps) { const t = (local(x + dx * d, z + dz * d) - h0) / d; if (t > m) m = t; }
            occ += m / Math.sqrt(1 + m * m);   // sin of the horizon angle
        }
        let sm = -1;
        for (const d of sunSteps) { const t = (local(x + SUN_DX * d, z + SUN_DZ * d) - h0) / d; if (t > sm) sm = t; }
        out[q * 2] = 1 - occ / 8;
        out[q * 2 + 1] = clamp((SUN_TAN - sm) / 0.06 + 0.5, 0, 1);
    }
    return out;
}

// ───────────────────────── terrain material ─────────────────────────
const NEAR_SCALE = 5.3, FAR_SCALE = 47.0, ROCK_SCALE = 9.0;
// Quality: High keeps everything, with normal maps faded out by 120 m (detail beyond that is below a
// pixel); Medium ends them at 80 m; Low draws one ground layer, top-down rock, walls only within
// 15 m of the road and without normal maps, flat water without ripple lookups, normal maps to 50 m.
// Defines, so a level change recompiles the two terrain programs once.
const TERRAIN_LEVELS = { high: [0, 30, 120], medium: [1, 25, 80], low: [2, 20, 50] };
export function setTerrainQuality(m, level) {
    const [q, n0, n1] = TERRAIN_LEVELS[level] || TERRAIN_LEVELS.high;
    const d = { TERRAIN_Q: q, NRM_NEAR: n0.toFixed(1), NRM_FAR: n1.toFixed(1) };
    if (m.defines && m.defines.TERRAIN_Q === q) return;
    m.defines = d; m.needsUpdate = true;
}
export function terrainMaterial(grid, lcTex, detail, ground, level = 'high', grade = {}) {
    const m = new THREE.MeshLambertMaterial({ color: 0xffffff });
    m.onBeforeCompile = sh => {
        Object.assign(sh.uniforms, {
            uLc0: { value: lcTex[0] }, uLc1: { value: lcTex[1] }, uDetail: { value: detail },
            uAlb: { value: ground.albedo }, uNor: { value: ground.normal },
            uRockGain: { value: grade.rock || new THREE.Vector3(1, 1, 1) }, uScreeGain: { value: grade.scree || new THREE.Vector3(1, 1, 1) }, uSnowLine: { value: grade.snowline ?? 3050 }, uGrassTint: { value: grade.grass || new THREE.Vector3(1, 1, 1) }, uTime: WORLD_TIME,
            uGrid: { value: new THREE.Vector4(grid.x0, grid.z0, 1 / ((grid.nx - 1) * grid.sp), 1 / ((grid.nz - 1) * grid.sp)) },
            uTexel: { value: new THREE.Vector2(0.5 / grid.nx, 0.5 / grid.nz) },
        });
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nattribute vec3 aLight;\nvarying vec3 vWPos;\nvarying vec3 vWNormal;\nvarying vec3 vLight;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvWNormal = normalize(mat3(modelMatrix) * objectNormal);\nvLight = aLight;');
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', `#include <common>
varying vec3 vWPos; varying vec3 vWNormal; varying vec3 vLight; uniform float uTime;
#if TERRAIN_Q >= 2
#define WATER_CHEAP
#endif
${WATER_GLSL}
uniform sampler2D uLc0; uniform sampler2D uLc1; uniform sampler2D uDetail; uniform vec4 uGrid; uniform vec2 uTexel;
uniform sampler2DArray uAlb; uniform sampler2DArray uNor; uniform vec3 uRockGain; uniform vec3 uScreeGain; uniform float uSnowLine; uniform vec3 uGrassTint;
vec3 srgbToLin(vec3 c) { return pow(c, vec3(2.2)); }
float lum(vec3 c) { return dot(c, vec3(0.3, 0.55, 0.15)); }`)
            .replace('vec4 diffuseColor = vec4( diffuse, opacity );', `
vec2 luv = clamp((vWPos.xz - uGrid.xy) * uGrid.zw, uTexel, 1.0 - uTexel);
vec4 la = texture2D(uLc0, luv);   // grass, forest, rock, water
vec4 lb = texture2D(uLc1, luv);   // urban, farm, snow, scrub
vec3 nz = texture2D(uDetail, vWPos.xz / 400.0).rgb;   // macro noise at ~100, 50 and 12 m
float dist = length(vWPos - cameraPosition);
float alt = vWPos.y;
vec3 N = normalize(vWNormal);
float up = N.y;

// ── base ground weights: 0 grass, 1 forest floor, 2 scree, 3 snow, 4 gravel ──
float midSteep = smoothstep(0.90, 0.78, up + (nz.g - 0.5) * 0.12);
float alpineZ = smoothstep(1900.0, 2500.0, alt + (nz.r - 0.5) * 300.0);
float wSnow = lb.b + smoothstep(uSnowLine - 150.0, uSnowLine + 150.0, alt + nz.r * 250.0) * smoothstep(0.55, 0.8, up) * 2.0;
float wl0 = (la.r + lb.g + lb.a + lb.r * 0.6) * (1.0 - 0.6 * alpineZ);
float wl1 = la.g;
float wl2 = la.b + la.a * 0.6 + midSteep * smoothstep(1250.0, 1900.0, alt) * 0.7 + (la.r + lb.a) * alpineZ * 0.6;
float wl3 = wSnow;
float wl4 = lb.r * 0.5;   // urban ground: mostly lawn, gravel shows through (and is never the only layer on Low)
// top two layers, unrolled with scalar compares (no dynamically indexed arrays)
float i1 = 0.0, w1 = wl0, i2 = 1.0, w2 = wl1;
if (w2 > w1) { i1 = 1.0; i2 = 0.0; w1 = wl1; w2 = wl0; }
#define TOP2(K, W) if (W > w1) { i2 = i1; w2 = w1; i1 = K; w1 = W; } else if (W > w2) { i2 = K; w2 = W; }
TOP2(2.0, wl2) TOP2(3.0, wl3) TOP2(4.0, wl4)
float ws = max(w1 + w2, 1e-3); w1 /= ws; w2 /= ws;

// ── two-scale top-down sampling ──
vec2 uvN = vWPos.xz / ${NEAR_SCALE.toFixed(2)}, uvF = vWPos.xz / ${FAR_SCALE.toFixed(2)} + 0.37;
vec4 a1 = texture(uAlb, vec3(uvN, i1));
vec4 a2 = a1;
#if TERRAIN_Q < 2
if (w2 > 0.015) a2 = texture(uAlb, vec3(uvN, i2));   // most fragments sit inside one class
else w2 = 0.0;
#else
w2 = 0.0;   // Low: dominant layer only
#endif
// the far-scale sample of the dominant layer modulates both, breaking up the near tiling
vec3 f1 = texture(uAlb, vec3(uvF, i1)).rgb;
float farMix = 0.35 + 0.45 * smoothstep(20.0, 400.0, dist);
vec3 c1 = mix(a1.rgb, f1, farMix), c2 = a2.rgb * mix(1.0, lum(f1) / max(lum(a1.rgb), 0.02), farMix * 0.5);
// height blend: the occlusion channel stands in for height, so grass tufts poke through gravel
float hb = 0.35 * (1.0 - smoothstep(200.0, 1500.0, dist));
float ma = max(w1 + a1.a * hb, w2 + a2.a * hb) - 0.18;
float b1 = max(w1 + a1.a * hb - ma, 0.0), b2 = max(w2 + a2.a * hb - ma, 0.0);
float bs = max(b1 + b2, 1e-4); b1 /= bs; b2 /= bs;
// per-layer tints: lusher valley grass, drier alpine meadow, shaded forest floor fading to canopy
float farm = lb.g / max(la.r + lb.g + lb.a, 1e-3);
vec3 tGrass = mix(mix(vec3(0.74, 1.04, 0.92), vec3(0.95, 1.02, 0.70), farm), vec3(1.05, 0.98, 0.72), alpineZ) * (0.86 + 0.28 * nz.r) * uGrassTint;
vec3 tScree = vec3(0.98, 0.96, 0.92) * (0.9 + 0.2 * nz.g) * uScreeGain;
#define TINT(I) (I < 0.5 ? tGrass : I < 1.5 ? vec3(0.30, 0.42, 0.24) : I < 2.5 ? tScree : I < 3.5 ? vec3(1.06, 1.08, 1.12) : vec3(0.86, 0.87, 0.88))
vec3 col = c1 * TINT(i1) * b1 + c2 * TINT(i2) * b2;
float canopy = (float(i1 == 1.0) * b1 + float(i2 == 1.0) * b2) * smoothstep(120.0, 1800.0, dist);
col = mix(col, srgbToLin(vec3(0.23, 0.32, 0.17)) * (0.85 + 0.3 * nz.g), canopy);
float aoTex = mix(a1.a * b1 + a2.a * b2, 1.0, smoothstep(30.0, 300.0, dist));

// ── normals: distance-faded tangent-space detail on the top-down projection ──
vec3 nW = N;
float nk = 1.0 - smoothstep(NRM_NEAR, NRM_FAR, dist);   // per quality level
if (nk > 0.0) {
    // dominant layer's normal map only (one lookup), faded by its blend share
    float ni = b1 >= b2 ? i1 : i2;
    vec2 nt = (texture(uNor, vec3(uvN, ni)).xy * 2.0 - 1.0) * max(b1, b2) * nk;
    vec3 T = normalize(vec3(1.0, 0.0, 0.0) - N * N.x), B = normalize(vec3(0.0, 0.0, -1.0) + N * N.z);
    nW = normalize(N + T * nt.x + B * nt.y);
}

// ── rock: biplanar side projections on steep faces ──
float wRock = smoothstep(0.80, 0.62, up + (nz.b - 0.5) * 0.10 - la.b * 0.10) * (1.0 - la.a) * (1.0 - wSnow * 0.5);
if (wRock > 0.003) {
#if TERRAIN_Q < 2
    vec2 bw = pow(abs(N.zx), vec2(4.0)); bw /= max(bw.x + bw.y, 1e-4);
    float sz = N.z >= 0.0 ? 1.0 : -1.0, sx = N.x >= 0.0 ? 1.0 : -1.0;
    vec2 uz = vec2(vWPos.x * sz, -vWPos.y) / ${ROCK_SCALE.toFixed(1)}, ux = vec2(-vWPos.z * sx, -vWPos.y) / ${ROCK_SCALE.toFixed(1)};
    vec4 rz = texture(uAlb, vec3(uz, 5.0)), rx = texture(uAlb, vec3(ux, 5.0));
    vec4 rc = rz * bw.x + rx * bw.y;
#else
    vec4 rc = texture(uAlb, vec3(vWPos.xz / ${ROCK_SCALE.toFixed(1)}, 5.0));   // Low: plain top-down rock
#endif
    vec3 rockCol = rc.rgb * uRockGain * mix(vec3(0.95, 0.93, 0.90), vec3(1.08, 1.04, 0.98), nz.g) * (0.8 + 0.4 * nz.r);
    // rock breaks through in its darker cracks first
    float rb = smoothstep(0.0, 1.0, clamp(wRock * 1.6 - 0.3 + (0.5 - rc.a) * 0.6, 0.0, 1.0));
    col = mix(col, rockCol, rb);
    aoTex = mix(aoTex, mix(rc.a, 1.0, smoothstep(30.0, 300.0, dist)), rb);
#if TERRAIN_Q < 2
    if (nk > 0.0) {
        vec2 nzs = texture(uNor, vec3(uz, 5.0)).xy * 2.0 - 1.0;
        vec2 nxs = texture(uNor, vec3(ux, 5.0)).xy * 2.0 - 1.0;
        vec3 pz = vec3(sz, 0.0, 0.0) * nzs.x + vec3(0.0, 1.0, 0.0) * nzs.y;
        vec3 px = vec3(0.0, 0.0, -sx) * nxs.x + vec3(0.0, 1.0, 0.0) * nxs.y;
        nW = normalize(mix(nW, normalize(N + (pz * bw.x + px * bw.y) * 1.2 * nk), rb));
    }
#endif
}

// ── retaining walls: very steep cut/fill faces within ~25 m of the road ──
#if TERRAIN_Q >= 2
float wWall = (1.0 - smoothstep(10.0, 15.0, vLight.z)) * smoothstep(0.60, 0.46, up) * (1.0 - la.a);   // Low: walls right at the road only
#else
float wWall = (1.0 - smoothstep(17.0, 26.0, vLight.z)) * smoothstep(0.60, 0.46, up) * (1.0 - la.a);
#endif
if (wWall > 0.003) {
    vec2 wbw = pow(abs(N.zx), vec2(6.0)); wbw /= max(wbw.x + wbw.y, 1e-4);
    float wsz = N.z >= 0.0 ? 1.0 : -1.0, wsx = N.x >= 0.0 ? 1.0 : -1.0;
    vec2 wz = vec2(vWPos.x * wsz, -vWPos.y) / 3.2, wx = vec2(-vWPos.z * wsx, -vWPos.y) / 3.2;
    vec4 wc = texture(uAlb, vec3(wz, 6.0)) * wbw.x + texture(uAlb, vec3(wx, 6.0)) * wbw.y;
    vec3 wallCol = wc.rgb * vec3(1.05, 1.03, 1.0) * (0.9 + 0.2 * nz.b);
    float wb = smoothstep(0.15, 0.6, wWall);
    // lighter concrete capping along the wall's edge, where it rolls over into the slope
    float cap = smoothstep(0.35, 0.5, wb) * (1.0 - smoothstep(0.5, 0.65, wb));
    col = mix(col, wallCol, wb);
    col = mix(col, srgbToLin(vec3(0.66, 0.65, 0.62)), cap * 0.8);
    aoTex = mix(aoTex, mix(wc.a, 1.0, smoothstep(30.0, 300.0, dist)), wb);
#if TERRAIN_Q < 2
    if (nk > 0.0) {
        vec2 nzs = texture(uNor, vec3(wz, 6.0)).xy * 2.0 - 1.0;
        vec2 nxs = texture(uNor, vec3(wx, 6.0)).xy * 2.0 - 1.0;
        vec3 pz = vec3(wsz, 0.0, 0.0) * nzs.x + vec3(0.0, 1.0, 0.0) * nzs.y;
        vec3 px = vec3(0.0, 0.0, -wsx) * nxs.x + vec3(0.0, 1.0, 0.0) * nxs.y;
        nW = normalize(mix(nW, normalize(N + (pz * wbw.x + px * wbw.y) * 1.3 * nk), wb));
    }
#endif
}

// ── water and macro variation ──
col = mix(col, srgbToLin(vec3(0.07, 0.17, 0.19)), la.a * 0.9);
nW = normalize(mix(nW, N, la.a));
col *= 0.9 + 0.2 * nz.b * (1.0 - smoothstep(100.0, 900.0, dist)) + 0.12 * (nz.g - 0.5);
vec4 diffuseColor = vec4(col, opacity);`)
            .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(nW, 0.0)).xyz);')
            .replace('#include <aomap_fragment>', `
// sky visibility darkens creases and valley floors; ridges cast their shadow over the valley
reflectedLight.indirectDiffuse *= mix(0.55, 1.05, vLight.x) * (0.7 + 0.3 * aoTex);
reflectedLight.directDiffuse *= mix(0.2, 1.0, vLight.y) * (0.85 + 0.15 * aoTex);
#include <aomap_fragment>`)
            .replace('vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;',
                'vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;\nif (la.a > 0.02) outgoingLight = waterShade(outgoingLight, vWPos, uTime, uDetail, smoothstep(0.1, 0.6, la.a) * (1.0 - smoothstep(1500.0, 6000.0, dist)), 0.0);');
    };
    m.customProgramCacheKey = () => `cathill-terrain-v5-${m.defines.TERRAIN_Q}`;
    setTerrainQuality(m, level);
    return m;
}

// Grid → geometry for a rectangular window [i0..i1]×[j0..j1] at a stride, with an edge skirt.
export function gridGeometry(G, i0, j0, i1, j1, stride, normalsFrom, cx, cz, skirt = 8, light = null, heightAt = null, roadDist = null) {
    const nx = Math.floor((i1 - i0) / stride) + 1, nz = Math.floor((j1 - j0) / stride) + 1;
    const pos = [], nor = [], idx = [], lit = [];
    const vert = (i, j, drop) => {
        const q = j * G.nx + i, x = G.x0 + i * G.sp, z = G.z0 + j * G.sp, y = (heightAt ? heightAt(i, j) : G.h[q]) - drop;
        pos.push(x - cx, y, z - cz);
        const n = normalsFrom(i, j); nor.push(n[0], n[1], n[2]);
        if (light) lit.push(light[q * 2], light[q * 2 + 1], roadDist ? roadDist[q] : 99); else lit.push(1, 1, 99);
    };
    for (let b = 0; b < nz; b++) for (let a = 0; a < nx; a++) vert(Math.min(i0 + a * stride, i1), Math.min(j0 + b * stride, j1), 0);
    for (let b = 0; b < nz - 1; b++) for (let a = 0; a < nx - 1; a++) {
        const q = b * nx + a; idx.push(q, q + nx, q + 1, q + 1, q + nx, q + nx + 1);
    }
    if (skirt) {   // perimeter ring dropped below the surface hides LOD cracks
        const ring = [];
        for (let a = 0; a < nx; a++) ring.push([a, 0]);
        for (let b = 1; b < nz; b++) ring.push([nx - 1, b]);
        for (let a = nx - 2; a >= 0; a--) ring.push([a, nz - 1]);
        for (let b = nz - 2; b > 0; b--) ring.push([0, b]);
        const base = pos.length / 3;
        for (const [a, b] of ring) vert(Math.min(i0 + a * stride, i1), Math.min(j0 + b * stride, j1), skirt);
        for (let k = 0; k < ring.length; k++) {
            const k2 = (k + 1) % ring.length, t0 = ring[k][1] * nx + ring[k][0], t1 = ring[k2][1] * nx + ring[k2][0];
            idx.push(t0, base + k, t1, t1, base + k, base + k2);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute('aLight', new THREE.Float32BufferAttribute(lit, 3));
    g.setIndex(idx);
    g.computeBoundingSphere();
    return g;
}

export function gridNormals(G) {
    return (i, j) => {
        const h = (a, b) => G.h[clamp(b, 0, G.nz - 1) * G.nx + clamp(a, 0, G.nx - 1)];
        const dx = (h(i + 1, j) - h(i - 1, j)) / (2 * G.sp), dz = (h(i, j + 1) - h(i, j - 1)) / (2 * G.sp);
        const l = Math.hypot(dx, 1, dz); return [-dx / l, 1 / l, -dz / l];
    };
}

// Adds the far backdrop and the near corridor (64-cell chunks, three LOD strides) to ctx.scene.
// ctx.ground is the texture set from loadGroundTextures().
export function buildTerrain({ scene, pack, meta, routeId, route, near, far, ground, qualityLevel = 'high', onQuality }) {
    const detail = sharedDetailTexture();
    const palette = routePalette(meta, routeId);
    const grade = paletteGrade(palette);
    if (palette?.urbanRoad) flushRoad(near, route);
    const farMat = terrainMaterial(far, landcoverTextures(pack.data.farLC, far.nx, far.nz), detail, ground, qualityLevel, grade);
    const nearMat = terrainMaterial(near, landcoverTextures(pack.data.nearLC, near.nx, near.nz), detail, ground, qualityLevel, grade);
    onQuality?.push(level => { setTerrainQuality(farMat, level); setTerrainQuality(nearMat, level); });
    const hAt = (x, z) => near.contains(x, z, near.sp) ? near.at(x, z) : far.at(x, z);
    const nearLight = horizonLight(near, hAt, 4096);
    const nearRoadD = roadDistance(near, route, 32);
    const farLight = horizonLight(far, (x, z) => far.at(x, z), 6400);
    {   // far backdrop, sunk under the detailed corridor
        const fh = { ...far, h: Float32Array.from(far.h) };
        for (let j = 0; j < far.nz; j++) for (let i = 0; i < far.nx; i++) {
            if (near.contains(far.x0 + i * far.sp, far.z0 + j * far.sp, far.sp * 1.5)) fh.h[j * far.nx + i] -= 45;
        }
        const g = gridGeometry(fh, 0, 0, far.nx - 1, far.nz - 1, 1, gridNormals(far), 0, 0, 0, farLight);
        // drawn after the opaque corridor so the depth test rejects the sunk backdrop underneath it
        // instead of running the splatting shader twice for those pixels
        const m = new THREE.Mesh(g, farMat); m.receiveShadow = true; m.renderOrder = 1; scene.add(m);
    }
    const CH = 64, nearNormals = gridNormals(near);
    // Coarse LOD strides interpolate across the bench carved for the road and can rise above it.
    // Near the road a coarse vertex takes the lowest fine sample within ±stride cells, so every
    // coarse triangle stays at or below the fine surface (and so below the road) there.
    const benchSafe = stride => {
        const mask = roadMask(near, route, 15 + stride * near.sp * 1.5);
        return (i, j) => {
            if (!mask[j * near.nx + i]) return near.h[j * near.nx + i];
            let m = Infinity;
            for (let b = Math.max(0, j - stride); b <= Math.min(near.nz - 1, j + stride); b++)
                for (let a = Math.max(0, i - stride); a <= Math.min(near.nx - 1, i + stride); a++) m = Math.min(m, near.h[b * near.nx + a]);
            return m;
        };
    };
    const chunks = [];
    for (let j0 = 0; j0 < near.nz - 1; j0 += CH) for (let i0 = 0; i0 < near.nx - 1; i0 += CH) {
        const i1 = Math.min(i0 + CH, near.nx - 1), j1 = Math.min(j0 + CH, near.nz - 1);
        const cx = near.x0 + (i0 + i1) / 2 * near.sp, cz = near.z0 + (j0 + j1) / 2 * near.sp;
        // THREE.LOD measures camera distance to the LOD object's position, so it must sit at the chunk's
        // own height: at y = 0 the camera's altitude (700–2,800 m) would count as distance and nearby
        // chunks would drop to coarse levels that rise over the carved road.
        let hs = 0, hn = 0;
        for (let j = j0; j <= j1; j += 4) for (let i = i0; i <= i1; i += 4) { hs += near.h[j * near.nx + i]; hn++; }
        const cy = hs / hn;
        const lod = new THREE.LOD(); lod.position.set(cx, cy, cz);
        [[1, 0], [2, 900], [4, 2400]].forEach(([stride, dist]) => {
            const g = gridGeometry(near, i0, j0, i1, j1, stride, nearNormals, cx, cz, 6, nearLight, stride > 1 ? benchSafe(stride) : null, nearRoadD);
            g.translate(0, -cy, 0);
            const m = new THREE.Mesh(g, nearMat);
            m.receiveShadow = true; lod.addLevel(m, dist);
        });
        scene.add(lod); chunks.push({ lod, cx, cz });
    }
    return { chunks, sunAt: (x, z) => sampleLight(near, nearLight, x, z, 1) };
}

// Per-route grading of the rock and scree photos: linear gain that moves each photo's mean colour
// to the palette's sRGB target (e.g. Ventoux's pale limestone). No palette → unchanged.
const PHOTO_MEAN = { rock: [79, 77, 70], scree: [121, 113, 100] };   // sRGB means of the CC0 albedos
const toLin = c => (c / 255) ** 2.2;
export function paletteGrade(palette) {
    const out = {};
    for (const k of ['rock', 'scree']) {
        const t = palette?.[k]; if (!Array.isArray(t) || t.length < 3) continue;
        out[k] = new THREE.Vector3(...[0, 1, 2].map(c => clamp(toLin(t[c]) / toLin(PHOTO_MEAN[k][c]), 0.2, 10)));
    }
    if (Array.isArray(palette?.grassTint)) out.grass = new THREE.Vector3(...palette.grassTint);
    if (Number.isFinite(palette?.snowline)) out.snowline = palette.snowline;   // m, late-summer snow line (default 3050)
    return out;
}

// Flat urban drives: the pack carves the corridor 0.3 m under the road with a bench, which reads as a
// raised causeway in a park. Lift the ground to 8 cm under the road within 5 m of the centreline
// (blending back to the pack's terrain by 12 m), so lawns meet the kerb. Runs before anything
// samples the grid, so trees, buildings and the shading all see the same ground.
export function flushRoad(G, route) {
    const R = 12, rc = Math.ceil(R / G.sp), best = new Float32Array(G.nx * G.nz).fill(1e9), by = new Float32Array(G.nx * G.nz);
    for (let k = 0; k < route.N; k++) {
        const fx = (route.X[k] - G.x0) / G.sp, fz = (route.Z[k] - G.z0) / G.sp, ci = Math.round(fx), cj = Math.round(fz);
        for (let j = Math.max(0, cj - rc); j <= Math.min(G.nz - 1, cj + rc); j++)
            for (let i = Math.max(0, ci - rc); i <= Math.min(G.nx - 1, ci + rc); i++) {
                const q = j * G.nx + i, d = Math.hypot(i - fx, j - fz) * G.sp;
                if (d < best[q]) { best[q] = d; by[q] = route.Y[k]; }
            }
    }
    for (let q = 0; q < best.length; q++) {
        if (best[q] >= R) continue;
        const t = clamp((best[q] - 5) / (R - 5), 0, 1), w = 1 - t * t * (3 - 2 * t);
        const flush = by[q] - 0.08;
        G.h[q] = Math.min(flush, G.h[q] + (flush - G.h[q]) * w);   // never above the road
    }
}

// Distance (m) from each grid vertex to the road centreline, capped at r.
export function roadDistance(G, route, r) {
    const d = new Float32Array(G.nx * G.nz).fill(r), rc = Math.ceil(r / G.sp);
    for (let k = 0; k < route.N; k += 2) {
        const fx = (route.X[k] - G.x0) / G.sp, fz = (route.Z[k] - G.z0) / G.sp, ci = Math.round(fx), cj = Math.round(fz);
        for (let j = Math.max(0, cj - rc); j <= Math.min(G.nz - 1, cj + rc); j++)
            for (let i = Math.max(0, ci - rc); i <= Math.min(G.nx - 1, ci + rc); i++) {
                const q = j * G.nx + i, v = Math.hypot(i - fx, j - fz) * G.sp; if (v < d[q]) d[q] = v;
            }
    }
    return d;
}

// Grid cells within r metres of the road centreline.
export function roadMask(G, route, r) {
    const mask = new Uint8Array(G.nx * G.nz), rc = Math.ceil(r / G.sp), r2 = r * r;
    for (let k = 0; k < route.N; k += 2) {
        const fx = (route.X[k] - G.x0) / G.sp, fz = (route.Z[k] - G.z0) / G.sp, ci = Math.round(fx), cj = Math.round(fz);
        for (let j = Math.max(0, cj - rc); j <= Math.min(G.nz - 1, cj + rc); j++)
            for (let i = Math.max(0, ci - rc); i <= Math.min(G.nx - 1, ci + rc); i++)
                if (((i - fx) ** 2 + (j - fz) ** 2) * G.sp * G.sp <= r2) mask[j * G.nx + i] = 1;
    }
    return mask;
}

function sampleLight(G, light, x, z, c) {
    const fx = clamp((x - G.x0) / G.sp, 0, G.nx - 1.001), fz = clamp((z - G.z0) / G.sp, 0, G.nz - 1.001);
    const i = fx | 0, j = fz | 0, u = fx - i, v = fz - j, a = j * G.nx + i;
    const L = q => light[q * 2 + c];
    return lerp(lerp(L(a), L(a + 1), u), lerp(L(a + G.nx), L(a + G.nx + 1), u), v);
}
