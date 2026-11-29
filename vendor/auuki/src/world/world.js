// CATHILL World renderer: a real climb, built from a route pack, drawn behind the Ride page.
// Position, speed and effort come from Auuki through the bridge; this file only draws.

import * as THREE from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { parsePack, createRoute, heightGrid, clamp, lerp } from './route.js';
import { createBridge } from './bridge.js';

const ROUTES = {
    'alpe-dhuez': new URL('./routes/alpe-dhuez.pack', import.meta.url),
};
const ROAD_HALF = 3.3;                 // m, half carriageway
const SUN_DIR = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - 38), THREE.MathUtils.degToRad(215));
const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const fmtKm = m => (m / 1000).toFixed(1);

function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function hash2(x, y) { let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
function vnoise(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y), u = x - xi, v = y - yi, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v);
    return lerp(lerp(hash2(xi, yi), hash2(xi + 1, yi), a), lerp(hash2(xi, yi + 1), hash2(xi + 1, yi + 1), a), b);
}
const srgb = hex => new THREE.Color(hex);   // three r152+: Color(hex) is sRGB in, linear stored

// ───────────────────────── textures ─────────────────────────
function detailTexture() {    // tileable value noise at three frequencies (r, g, b)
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

// Landcover classes → two RGBA weight textures (8 classes), softened so borders blend.
function landcoverTextures(lc, nx, nz) {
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

function canvasTexture(w, h, draw, { repeat = false, srgbSpace = true } = {}) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c);
    if (srgbSpace) t.colorSpace = THREE.SRGBColorSpace;
    if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
}

// ───────────────────────── terrain material ─────────────────────────
function terrainMaterial(grid, lcTex, detail) {
    const m = new THREE.MeshLambertMaterial({ color: 0xffffff });
    m.onBeforeCompile = sh => {
        Object.assign(sh.uniforms, {
            uLc0: { value: lcTex[0] }, uLc1: { value: lcTex[1] }, uDetail: { value: detail },
            uGrid: { value: new THREE.Vector4(grid.x0, grid.z0, 1 / ((grid.nx - 1) * grid.sp), 1 / ((grid.nz - 1) * grid.sp)) },
            uTexel: { value: new THREE.Vector2(0.5 / grid.nx, 0.5 / grid.nz) },
        });
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNormal;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvWNormal = normalize(mat3(modelMatrix) * objectNormal);');
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', `#include <common>
varying vec3 vWPos; varying vec3 vWNormal;
uniform sampler2D uLc0; uniform sampler2D uLc1; uniform sampler2D uDetail; uniform vec4 uGrid; uniform vec2 uTexel;
vec3 srgbToLin(vec3 c) { return pow(c, vec3(2.2)); }`)
            .replace('vec4 diffuseColor = vec4( diffuse, opacity );', `
vec2 luv = clamp((vWPos.xz - uGrid.xy) * uGrid.zw, uTexel, 1.0 - uTexel);
vec4 la = texture2D(uLc0, luv);   // grass, forest, rock, water
vec4 lb = texture2D(uLc1, luv);   // urban, farm, snow, scrub
float n1 = texture2D(uDetail, vWPos.xz / 420.0).r;
float n2 = texture2D(uDetail, vWPos.xz / 61.0).g;
float n3 = texture2D(uDetail, vWPos.xz / 7.3).b;
float alt = vWPos.y;
vec3 grassLo = srgbToLin(vec3(0.42, 0.53, 0.24)), grassHi = srgbToLin(vec3(0.55, 0.58, 0.30));
vec3 alpine  = srgbToLin(vec3(0.55, 0.53, 0.36));
vec3 grass   = mix(mix(grassLo, grassHi, n1), alpine, smoothstep(1850.0, 2300.0, alt + (n2 - 0.5) * 160.0));
vec3 forest  = srgbToLin(vec3(0.20, 0.27, 0.15));
vec3 rock    = mix(srgbToLin(vec3(0.50, 0.48, 0.45)), srgbToLin(vec3(0.62, 0.59, 0.54)), n2);
vec3 water   = srgbToLin(vec3(0.24, 0.40, 0.50));
vec3 urban   = srgbToLin(vec3(0.56, 0.54, 0.50));
vec3 farm    = mix(srgbToLin(vec3(0.55, 0.60, 0.30)), srgbToLin(vec3(0.66, 0.62, 0.38)), n2);
vec3 snow    = srgbToLin(vec3(0.94, 0.96, 0.98));
vec3 scrub   = srgbToLin(vec3(0.36, 0.42, 0.22));
float wsum = dot(la, vec4(1.0)) + dot(lb, vec4(1.0));
vec3 col = (grass * la.r + forest * la.g + rock * la.b + water * la.a + urban * lb.r + farm * lb.g + snow * lb.b + scrub * lb.a) / max(wsum, 0.001);
float up = normalize(vWNormal).y;
float steep = (1.0 - smoothstep(0.52, 0.72, up + (n2 - 0.5) * 0.10)) * (1.0 - la.a);   // GLSL smoothstep needs edge0 < edge1
col = mix(col, rock * (0.85 + 0.3 * n3), steep);
col = mix(col, snow, smoothstep(2700.0 + n1 * 250.0, 2900.0 + n1 * 250.0, alt) * smoothstep(0.55, 0.8, up));
col *= 0.86 + 0.18 * n3 + 0.10 * (n2 - 0.5);
vec4 diffuseColor = vec4(col, opacity);`);
    };
    return m;
}

// Grid → geometry for a rectangular window [i0..i1]×[j0..j1] at a stride, with an edge skirt.
function gridGeometry(G, i0, j0, i1, j1, stride, normalsFrom, cx, cz, skirt = 8) {
    const nx = Math.floor((i1 - i0) / stride) + 1, nz = Math.floor((j1 - j0) / stride) + 1;
    const pos = [], nor = [], idx = [];
    const vert = (i, j, drop) => {
        const x = G.x0 + i * G.sp, z = G.z0 + j * G.sp, y = G.h[j * G.nx + i] - drop;
        pos.push(x - cx, y, z - cz);
        const n = normalsFrom(i, j); nor.push(n[0], n[1], n[2]);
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
    g.setIndex(idx);
    g.computeBoundingSphere();
    return g;
}

function gridNormals(G) {
    return (i, j) => {
        const h = (a, b) => G.h[clamp(b, 0, G.nz - 1) * G.nx + clamp(a, 0, G.nx - 1)];
        const dx = (h(i + 1, j) - h(i - 1, j)) / (2 * G.sp), dz = (h(i, j + 1) - h(i, j - 1)) / (2 * G.sp);
        const l = Math.hypot(dx, 1, dz); return [-dx / l, 1 / l, -dz / l];
    };
}

// ───────────────────────── vegetation ─────────────────────────
function conifer(radius, height, color) {
    const parts = [];
    const trunk = new THREE.CylinderGeometry(0.12 * radius, 0.16 * radius, 0.35 * height, 5); trunk.translate(0, 0.175 * height, 0);
    parts.push(paint(trunk, 0x4a3626));
    for (let k = 0; k < 3; k++) {
        const r = radius * (1 - k * 0.24), h = height * (0.42 - k * 0.04);
        const cone = new THREE.ConeGeometry(r, h, 7); cone.translate(0, height * (0.38 + k * 0.2) + h * 0.2, 0);
        parts.push(paint(cone, color));
    }
    return mergeGeometries(parts);
}
function broadleaf(radius, height) {
    const trunk = new THREE.CylinderGeometry(0.1 * radius, 0.14 * radius, 0.5 * height, 5); trunk.translate(0, 0.25 * height, 0);
    const crown = new THREE.IcosahedronGeometry(radius, 1); crown.scale(1, 0.85, 1); crown.translate(0, height * 0.62, 0);
    return mergeGeometries([paint(trunk, 0x5a4532), paint(crown, 0x5f7f38)]);
}
function paint(g, hex) {
    g = g.index ? g.toNonIndexed() : g;
    const c = srgb(hex), n = g.attributes.position.count, col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.deleteAttribute('uv');
    return g;
}
function billboardGeometry() {   // two crossed quads, normals up so lighting is even all round
    const g = new THREE.BufferGeometry(), p = [], uv = [], n = [];
    for (const r of [0, Math.PI / 2]) {
        const cx = Math.cos(r) * 2.6, cz = Math.sin(r) * 2.6;
        p.push(-cx, 0, -cz, cx, 0, cz, cx, 10, cz, -cx, 0, -cz, cx, 10, cz, -cx, 10, -cz);
        uv.push(0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1);
        for (let k = 0; k < 6; k++) n.push(0, 1, 0);
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3));
    return g;
}
function treeSpriteTexture() {
    return canvasTexture(128, 256, (g, w, h) => {
        g.clearRect(0, 0, w, h);
        g.fillStyle = '#4a3626'; g.fillRect(w / 2 - 5, h * 0.78, 10, h * 0.22);
        for (let k = 0; k < 4; k++) {
            const top = h * (0.02 + k * 0.17), bot = h * (0.42 + k * 0.13), half = w * (0.22 + k * 0.08);
            const grad = g.createLinearGradient(w / 2 - half, 0, w / 2 + half, 0);
            grad.addColorStop(0, '#2c4421'); grad.addColorStop(0.55, '#3f5f2c'); grad.addColorStop(1, '#253a1c');
            g.fillStyle = grad; g.beginPath(); g.moveTo(w / 2, top); g.lineTo(w / 2 + half, bot); g.lineTo(w / 2 - half, bot); g.closePath(); g.fill();
        }
    });
}

// ───────────────────────── main ─────────────────────────
export async function mountWorld({ root, hud, settings, onSettings, devSim = false }) {
    const url = ROUTES[settings.route] || ROUTES['alpe-dhuez'];
    const res = await fetch(url);
    if (!res.ok) throw new Error(`route pack ${res.status}`);
    const pack = parsePack(await res.arrayBuffer());
    const route = createRoute(pack);
    const { meta } = pack;
    const near = heightGrid(meta.near, pack.data.nearH, meta.height);
    const far = heightGrid(meta.far, pack.data.farH, meta.height);
    const groundAt = (x, z) => near.contains(x, z, near.sp) ? near.at(x, z) : far.at(x, z);
    const { X, Z, Y, TX, TZ, K, STEP, N, L } = route;

    // spatial hash of road samples, for keeping trees and houses off the road
    const HC = 40, hmap = new Map(), hk = (a, b) => a * 100003 + b;
    for (let i = 0; i < N; i += 2) { const k = hk(Math.floor(X[i] / HC), Math.floor(Z[i] / HC)); if (!hmap.has(k)) hmap.set(k, []); hmap.get(k).push(i); }
    function nearestRoad(x, z, maxD) {
        const r = Math.ceil(maxD / HC), cx = Math.floor(x / HC), cz = Math.floor(z / HC); let bd = maxD * maxD, bi = -1;
        for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) { const arr = hmap.get(hk(cx + a, cz + b)); if (!arr) continue; for (const i of arr) { const d = (X[i] - x) ** 2 + (Z[i] - z) ** 2; if (d < bd) { bd = d; bi = i; } } }
        return { d: Math.sqrt(bd), i: bi };
    }

    // ── renderer ──
    root.innerHTML = '';
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    let pixelRatio = Math.min(devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(pixelRatio);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.7;
    root.append(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(55, 1, 0.3, 40000);
    const FOG = srgb(0xb9cbdc);
    scene.fog = new THREE.Fog(FOG, 1200, 14000);
    scene.background = FOG;

    const sky = new Sky(); sky.scale.setScalar(36000);
    Object.assign(sky.material.uniforms, {});
    sky.material.uniforms.turbidity.value = 5.5; sky.material.uniforms.rayleigh.value = 1.4;
    sky.material.uniforms.mieCoefficient.value = 0.004; sky.material.uniforms.mieDirectionalG.value = 0.82;
    sky.material.uniforms.sunPosition.value.copy(SUN_DIR);
    scene.add(sky);

    scene.add(new THREE.HemisphereLight(srgb(0xd6e6ff), srgb(0x56603c), 1.7));
    const sun = new THREE.DirectionalLight(srgb(0xfff0dc), 2.3);
    sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 50, far: 900 });
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.04;
    scene.add(sun, sun.target);

    // ── terrain ──
    const detail = detailTexture();
    const farMat = terrainMaterial(far, landcoverTextures(pack.data.farLC, far.nx, far.nz), detail);
    const nearMat = terrainMaterial(near, landcoverTextures(pack.data.nearLC, near.nx, near.nz), detail);
    {   // far backdrop, sunk under the detailed corridor
        const fh = { ...far, h: Float32Array.from(far.h) };
        for (let j = 0; j < far.nz; j++) for (let i = 0; i < far.nx; i++) {
            if (near.contains(far.x0 + i * far.sp, far.z0 + j * far.sp, far.sp * 1.5)) fh.h[j * far.nx + i] -= 45;
        }
        const g = gridGeometry(fh, 0, 0, far.nx - 1, far.nz - 1, 1, gridNormals(far), 0, 0, 0);
        const m = new THREE.Mesh(g, farMat); m.receiveShadow = true; scene.add(m);
    }
    const CH = 64, nearNormals = gridNormals(near);
    const chunks = [];
    for (let j0 = 0; j0 < near.nz - 1; j0 += CH) for (let i0 = 0; i0 < near.nx - 1; i0 += CH) {
        const i1 = Math.min(i0 + CH, near.nx - 1), j1 = Math.min(j0 + CH, near.nz - 1);
        const cx = near.x0 + (i0 + i1) / 2 * near.sp, cz = near.z0 + (j0 + j1) / 2 * near.sp;
        const lod = new THREE.LOD(); lod.position.set(cx, 0, cz);
        [[1, 0], [2, 900], [4, 2400]].forEach(([stride, dist]) => {
            const m = new THREE.Mesh(gridGeometry(near, i0, j0, i1, j1, stride, nearNormals, cx, cz, 6), nearMat);
            m.receiveShadow = true; lod.addLevel(m, dist);
        });
        scene.add(lod); chunks.push({ lod, cx, cz });
    }

    // ── road ──
    const roadTex = canvasTexture(128, 1024, (g, w, h) => {
        g.fillStyle = '#4b4d50'; g.fillRect(0, 0, w, h);
        const r = rng(3);
        for (let i = 0; i < 9000; i++) { const v = 56 + r() * 40 | 0; g.fillStyle = `rgb(${v},${v},${v + 3})`; g.fillRect(r() * w, r() * h, 1.6, 1.6); }
        g.fillStyle = 'rgba(0,0,0,0.12)'; g.fillRect(w * 0.18, 0, w * 0.12, h); g.fillRect(w * 0.70, 0, w * 0.12, h);  // tyre tracks
        g.fillStyle = '#ecebe4'; g.fillRect(5, 0, 5, h); g.fillRect(w - 10, 0, 5, h);
        g.fillRect(w / 2 - 2.5, 0, 5, h * 0.45);
    }, { repeat: true });
    roadTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    {
        const pos = [], uv = [], idx = [], sPos = [], sIdx = [], skirt = [], kIdx = [];
        for (let i = 0; i < N; i++) {
            const rx = -TZ[i], rz = TX[i], y = Y[i] + 0.06;
            pos.push(X[i] - rx * ROAD_HALF, y, Z[i] - rz * ROAD_HALF, X[i] + rx * ROAD_HALF, y, Z[i] + rz * ROAD_HALF);
            uv.push(0, i * STEP / 16, 1, i * STEP / 16);
            for (const sd of [-1, 1]) {   // gravel shoulder, then a skirt down to the ground
                const ex = X[i] + rx * ROAD_HALF * sd, ez = Z[i] + rz * ROAD_HALF * sd;
                sPos.push(ex, y - 0.01, ez, ex + rx * sd * 0.9, y - 0.12, ez + rz * sd * 0.9);
                skirt.push(ex + rx * sd * 0.9, y - 0.12, ez + rz * sd * 0.9, ex + rx * sd * 1.6, y - 4, ez + rz * sd * 1.6);
            }
            if (i) {
                const a = (i - 1) * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
                const b = (i - 1) * 4;
                for (const arr of [sIdx, kIdx]) arr.push(b, b + 4, b + 1, b + 1, b + 4, b + 5, b + 2, b + 3, b + 6, b + 3, b + 7, b + 6);
            }
        }
        const mk = (p, ix, mat, uvs) => {
            const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
            if (uvs) g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
            g.setIndex(ix); g.computeVertexNormals();
            const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m); return m;
        };
        mk(pos, idx, new THREE.MeshLambertMaterial({ map: roadTex, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }), uv);
        mk(sPos, sIdx, new THREE.MeshLambertMaterial({ color: srgb(0x8c8679), side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
        mk(skirt, kIdx, new THREE.MeshLambertMaterial({ color: srgb(0x77705f), side: THREE.DoubleSide }));
    }

    // ── roadside furniture: guard rails where the ground falls away, posts, km markers, hairpin signs ──
    const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), sc = new THREE.Vector3(), ps = new THREE.Vector3(), up = V3(0, 1, 0), cc = new THREE.Color();
    {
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
        for (let s = 25; s < L; s += 50) {   // white delineator posts with a red band, alternating sides
            const i = Math.round(s / STEP), sd = (Math.round(s / 50) % 2) ? 1 : -1;
            bornes.push([X[i] - TZ[i] * (ROAD_HALF + 1.3) * sd, Y[i], Z[i] + TX[i] * (ROAD_HALF + 1.3) * sd]);
        }
        const bg = new THREE.BoxGeometry(0.16, 1.0, 0.16); bg.translate(0, 0.5, 0);
        const bm = new THREE.InstancedMesh(bg, new THREE.MeshLambertMaterial({ color: srgb(0xf2f2f2) }), bornes.length);
        const cap = new THREE.InstancedMesh(new THREE.BoxGeometry(0.17, 0.18, 0.17), new THREE.MeshLambertMaterial({ color: srgb(0xd8262c) }), bornes.length);
        bornes.forEach((p, k) => { m4.makeTranslation(p[0], p[1] + 0.02, p[2]); bm.setMatrixAt(k, m4); m4.makeTranslation(p[0], p[1] + 0.86, p[2]); cap.setMatrixAt(k, m4); });
        scene.add(bm, cap);

        // kilometre stones: distance to the summit and the average grade of the next km
        for (let s = 1000; s < L - 300; s += 1000) {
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

    // ── forests: 3D trees close by, crossed billboards further out, chunked for culling ──
    {
        const conGeo = [conifer(2.2, 11, 0x4d6e3a), conifer(1.8, 9, 0x436434)], leafGeo = broadleaf(2.6, 9);
        const treeMat = new THREE.MeshLambertMaterial({ vertexColors: true });
        const bbGeo = billboardGeometry();
        const bbMat = new THREE.MeshLambertMaterial({ map: treeSpriteTexture(), alphaTest: 0.45, side: THREE.DoubleSide });
        const r = rng(11);
        const buckets = new Map();   // chunk key → trees
        const TCH = 512;
        const place = (x, z, scale) => {
            const key = `${Math.floor(x / TCH)},${Math.floor(z / TCH)}`;
            if (!buckets.has(key)) buckets.set(key, []);
            const y = groundAt(x, z);
            const leafy = y < 1250 && hash2(x * 0.37 | 0, z * 0.37 | 0) < 0.45;
            buckets.get(key).push({ x, y, z, s: scale, rot: r() * 6.283, kind: leafy ? 2 : (r() < 0.5 ? 0 : 1), tint: r() });
        };
        const lcAt = (G, lc, x, z) => { const i = Math.round((x - G.x0) / G.sp), j = Math.round((z - G.z0) / G.sp); return (i < 0 || j < 0 || i >= G.nx || j >= G.nz) ? 0 : lc[j * G.nx + i]; };
        const treeLine = (x, z) => 1950 + vnoise(x / 400, z / 400) * 250;
        const slopeAt = (x, z) => Math.abs(groundAt(x + 4, z) - groundAt(x - 4, z)) / 8 + Math.abs(groundAt(x, z + 4) - groundAt(x, z - 4)) / 8;
        const SP = 11;   // near: one candidate per 11 m cell
        for (let z = near.z0; z < near.z1; z += SP) for (let x = near.x0; x < near.x1; x += SP) {
            const jx = x + (r() - 0.5) * SP, jz = z + (r() - 0.5) * SP;
            const c = lcAt(near, pack.data.nearLC, jx, jz);
            const p = c === 1 ? 0.8 : c === 7 ? 0.18 : c === 0 ? 0.012 : 0;
            if (r() > p) continue;
            const y = near.at(jx, jz); if (y > treeLine(jx, jz) || slopeAt(jx, jz) > 1.1) continue;
            if (nearestRoad(jx, jz, 9).i >= 0) continue;
            place(jx, jz, c === 7 ? 0.45 + r() * 0.3 : 0.7 + r() * 0.55);
        }
        const FSP = 33;  // backdrop outside the corridor
        for (let z = far.z0; z < far.z1; z += FSP) for (let x = far.x0; x < far.x1; x += FSP) {
            const jx = x + (r() - 0.5) * FSP, jz = z + (r() - 0.5) * FSP;
            if (near.contains(jx, jz)) continue;
            if (lcAt(far, pack.data.farLC, jx, jz) !== 1 || r() > 0.85) continue;
            if (far.at(jx, jz) > treeLine(jx, jz)) continue;
            place(jx, jz, 0.9 + r() * 0.6);
        }
        let total = 0;
        for (const [key, trees] of buckets) {
            const [bi, bj] = key.split(',').map(Number), cx = (bi + 0.5) * TCH, cz = (bj + 0.5) * TCH;
            const lod = new THREE.LOD(); lod.position.set(cx, 0, cz);
            const mkInst = (geo, mat, list, shadow) => {
                const im = new THREE.InstancedMesh(geo, mat, Math.max(1, list.length)); im.count = list.length;
                list.forEach((t, k) => {
                    q4.setFromAxisAngle(up, t.rot); sc.set(t.s, t.s * (0.9 + 0.25 * t.tint), t.s); ps.set(t.x - cx, t.y - 0.3, t.z - cz);
                    m4.compose(ps, q4, sc); im.setMatrixAt(k, m4);
                    const v = 0.78 + t.tint * 0.4; cc.setRGB(v * (0.92 + t.tint * 0.12), v, v * 0.9); im.setColorAt(k, cc);
                });
                im.castShadow = shadow; im.receiveShadow = true; im.computeBoundingSphere(); return im;
            };
            const near3d = new THREE.Group();
            for (const kind of [0, 1, 2]) {
                const list = trees.filter(t => t.kind === kind); if (!list.length) continue;
                near3d.add(mkInst(kind === 2 ? leafGeo : conGeo[kind], treeMat, list, true));
            }
            const mid = mkInst(bbGeo, bbMat, trees.map(t => ({ ...t, s: t.s * 1.05 })), false);
            const thin = mkInst(bbGeo, bbMat, trees.filter((_, k) => k % 3 === 0).map(t => ({ ...t, s: t.s * 1.25 })), false);
            lod.addLevel(near3d, 0); lod.addLevel(mid, 750); lod.addLevel(thin, 4200); lod.addLevel(new THREE.Group(), 12000);
            scene.add(lod); total += trees.length;
        }
        console.log(`CATHILL World: ${total} trees in ${buckets.size} chunks`);
    }

    // ── buildings: OpenStreetMap footprints when the pack has them, otherwise simple villages ──
    {
        const walls = [], roofs = [];
        const wallCols = [0xe6dcc6, 0xd8c8aa, 0xece6da, 0xcfbb98, 0xe2ddd3].map(srgb);
        const addPrism = (pts, y0, h, colIdx, gabled) => {
            const p = [], n = pts.length / 2, col = wallCols[colIdx % wallCols.length];
            const wallTop = gabled ? h * 0.78 : h;
            for (let k = 0; k < n; k++) {
                const a = k * 2, b = ((k + 1) % n) * 2;
                const ax = pts[a], az = pts[a + 1], bx = pts[b], bz = pts[b + 1];
                p.push(ax, y0, az, bx, y0, bz, bx, y0 + wallTop, bz, ax, y0, az, bx, y0 + wallTop, bz, ax, y0 + wallTop, az);
            }
            walls.push({ p, col });
            // roof: fan to the centroid (pyramid/hip for gabled, flat otherwise)
            let cx = 0, cz = 0; for (let k = 0; k < n; k++) { cx += pts[k * 2]; cz += pts[k * 2 + 1]; } cx /= n; cz /= n;
            const rp = [], top = y0 + h;
            for (let k = 0; k < n; k++) {
                const a = k * 2, b = ((k + 1) % n) * 2;
                rp.push(pts[a], y0 + wallTop, pts[a + 1], cx, gabled ? top : y0 + wallTop, cz, pts[b], y0 + wallTop, pts[b + 1]);
            }
            roofs.push({ p: rp, col: gabled ? srgb(0x5d4b41) : srgb(0x8d8a85) });
        };
        if (meta.buildings?.length) {
            meta.buildings.forEach((b, k) => addPrism(b.p, b.y - 0.5, b.h + 0.5, k, b.r === 1));
        } else {
            const r = rng(5), houses = [];
            const villages = [{ s0: 0, s1: 700, n: 55, spread: 80, tall: false }];
            let a = -1, b = -1; for (let i = 0; i < N; i++) { if (Y[i] > 930 && a < 0) a = i; if (Y[i] > 1000) { b = i; break; } }
            if (a > 0) villages.push({ s0: a * STEP, s1: b * STEP, n: 18, spread: 50, tall: false });
            villages.push({ s0: L - 1400, s1: L, n: 70, spread: 100, tall: true });
            for (const v of villages) {
                let n = 0, tries = 0;
                while (n < v.n && tries++ < v.n * 50) {
                    const s = lerp(v.s0, v.s1, r()), i = Math.round(s / STEP), sd = r() < 0.5 ? -1 : 1, off = lerp(12, v.spread, r());
                    const x = X[i] - TZ[i] * off * sd, z = Z[i] + TX[i] * off * sd;
                    if (nearestRoad(x, z, 10).i >= 0 || houses.some(h => Math.hypot(h[0] - x, h[1] - z) < 15)) continue;
                    const big = v.tall && r() < 0.45, w = big ? 14 + r() * 10 : 8 + r() * 4, d = big ? 11 + r() * 6 : 7 + r() * 3;
                    const h = big ? 12 + r() * 12 : 6 + r() * 3, ang = route.heading(i) + (r() < 0.5 ? 0 : Math.PI / 2);
                    const ca = Math.cos(ang), sa = Math.sin(ang), pts = [];
                    for (const [u, vv] of [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]) pts.push(x + u * ca - vv * sa, z + u * sa + vv * ca);
                    let y0 = Infinity; for (let k = 0; k < 4; k++) y0 = Math.min(y0, groundAt(pts[k * 2], pts[k * 2 + 1]));
                    houses.push([x, z]); addPrism(pts, y0 - 0.8, h + 0.8, n, true); n++;
                }
            }
        }
        const build = (list, side) => {
            if (!list.length) return null;
            const p = [], c = [];
            for (const it of list) { p.push(...it.p); for (let k = 0; k < it.p.length / 3; k++) c.push(it.col.r, it.col.g, it.col.b); }
            const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
            g.computeVertexNormals();
            const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true, side }));
            m.castShadow = true; m.receiveShadow = true; scene.add(m); return m;
        };
        build(walls, THREE.DoubleSide); build(roofs, THREE.DoubleSide);
    }

    // ── side roads and rivers from OpenStreetMap ──
    {
        const ribbons = (list, color, lift, maxW) => {
            const p = [], ix = [];
            for (const r of list) {
                const pts = r.p, w = Math.min(maxW, r.w) / 2; if (pts.length < 4) continue;
                const base = p.length / 3, n = pts.length / 2;
                for (let k = 0; k < n; k++) {
                    const a = Math.max(0, k - 1) * 2, b = Math.min(n - 1, k + 1) * 2;
                    let dx = pts[b] - pts[a], dz = pts[b + 1] - pts[a + 1]; const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
                    const x = pts[k * 2], z = pts[k * 2 + 1];
                    for (const sd of [-1, 1]) { const px = x - dz * w * sd, pz = z + dx * w * sd; p.push(px, groundAt(px, pz) + lift, pz); }
                    if (k) { const q = base + (k - 1) * 2; ix.push(q, q + 1, q + 2, q + 1, q + 3, q + 2); }
                }
            }
            if (!ix.length) return;
            const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setIndex(ix); g.computeVertexNormals();
            const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3, side: THREE.DoubleSide }));
            m.receiveShadow = true; scene.add(m);
        };
        const inCorr = r => r.p.length >= 4 && near.contains(r.p[0], r.p[1]);
        ribbons((meta.roads || []).filter(r => inCorr(r) && !r.t && !['path', 'footway', 'steps', 'bridleway'].includes(r.k)), srgb(0x4a4b4d), 0.25, 9);
        ribbons((meta.roads || []).filter(r => inCorr(r) && ['path', 'footway', 'track', 'bridleway'].includes(r.k)), srgb(0x9b8f74), 0.2, 3);
        ribbons((meta.rivers || []), srgb(0x4f7f99), 0.35, 20);
    }

    // ── rider ──
    const rider = new THREE.Group(), bike = new THREE.Group(); rider.add(bike); scene.add(rider); rider.rotation.order = 'YXZ';
    const mFrame = new THREE.MeshStandardMaterial({ color: 0x111418, metalness: 0.5, roughness: 0.4 }), mTyre = new THREE.MeshStandardMaterial({ color: 0x1b1b1b, roughness: 0.9 });
    const mJersey = new THREE.MeshStandardMaterial({ color: srgb(0xff6a2b), roughness: 0.65 }), mBib = new THREE.MeshStandardMaterial({ color: 0x15181d, roughness: 0.8 });
    const mSkin = new THREE.MeshStandardMaterial({ color: srgb(0xd9a27e), roughness: 0.8 }), mHelm = new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.35 });
    const tube = (a, b, r, m, parent = bike) => {
        const d = b.clone().sub(a), me = new THREE.Mesh(new THREE.CylinderGeometry(r, r, d.length(), 10), m);
        me.position.copy(a).addScaledVector(d, 0.5); me.quaternion.setFromUnitVectors(up, d.normalize()); me.castShadow = true; parent.add(me); return me;
    };
    const wheels = [];
    for (const z of [-0.5, 0.52]) {
        const w = new THREE.Group(); w.position.set(0, 0.34, z);
        const ty = new THREE.Mesh(new THREE.TorusGeometry(0.335, 0.022, 10, 48), mTyre); ty.rotation.y = Math.PI / 2; ty.castShadow = true; w.add(ty);
        const rim = new THREE.Mesh(new THREE.TorusGeometry(0.30, 0.02, 6, 48), mFrame); rim.rotation.y = Math.PI / 2; w.add(rim);
        for (let k = 0; k < 3; k++) { const sp = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.6, 0.03), mFrame); sp.rotation.x = k * Math.PI / 3; w.add(sp); }
        bike.add(w); wheels.push(w);
    }
    const RH = V3(0, .34, -.5), BB = V3(0, .29, 0), ST = V3(0, .80, -.14), HT = V3(0, .84, .40), HB = V3(0, .62, .45), FH = V3(0, .34, .52);
    tube(RH, BB, .016, mFrame); tube(RH, ST, .013, mFrame); tube(BB, ST, .02, mFrame); tube(ST, HT, .02, mFrame); tube(BB, HB, .024, mFrame); tube(HB, HT, .022, mFrame); tube(HB, FH, .016, mFrame);
    tube(V3(0, .84, .40), V3(0, .9, .47), .014, mFrame); tube(V3(-.21, .9, .47), V3(.21, .9, .47), .013, mFrame);
    const saddle = new THREE.Mesh(new THREE.BoxGeometry(.13, .04, .27), mBib); saddle.position.set(0, .87, -.17); bike.add(saddle);
    const body = new THREE.Group(); bike.add(body);
    const HIP = V3(0, .94, -.16), SH = V3(0, 1.36, .24);
    tube(HIP, SH, .13, mJersey, body);
    const helm = new THREE.Mesh(new THREE.SphereGeometry(.13, 16, 12), mHelm); helm.scale.set(1, .85, 1.25); helm.position.set(0, 1.53, .36); helm.castShadow = true; body.add(helm);
    const face = new THREE.Mesh(new THREE.SphereGeometry(.09, 12, 10), mSkin); face.position.set(0, 1.46, .42); body.add(face);
    for (const sx of [-.17, .17]) { tube(V3(sx, 1.34, .22), V3(sx * 1.15, 1.1, .36), .045, mJersey, body); tube(V3(sx * 1.15, 1.1, .36), V3(sx * 1.15, .9, .47), .04, mSkin, body); }
    const legs = [-1, 1].map(side => {
        const th = new THREE.Mesh(new THREE.CylinderGeometry(.075, .06, 1, 10), mBib), sh = new THREE.Mesh(new THREE.CylinderGeometry(.05, .04, 1, 10), mSkin);
        th.castShadow = sh.castShadow = true; bike.add(th, sh); return { side, th, sh };
    });
    const placeSeg = (m, a, b) => { const d = b.clone().sub(a), l = d.length(); m.position.copy(a).addScaledVector(d, .5); m.scale.set(1, l, 1); m.quaternion.setFromUnitVectors(up, d.normalize()); };
    const poseLegs = crank => {
        for (const g of legs) {
            const ang = crank + (g.side > 0 ? 0 : Math.PI), x = g.side * .1;
            const foot = V3(x, BB.y + Math.sin(ang) * .17, BB.z + Math.cos(ang) * .17), hip = V3(x, HIP.y, HIP.z), d = foot.distanceTo(hip), L1 = .46, L2 = .46;
            const a = Math.acos(clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1)); const dir = foot.clone().sub(hip).normalize(); const fw = V3(0, 0, 1);
            const perp = fw.clone().sub(dir.clone().multiplyScalar(fw.dot(dir))).normalize(); const knee = hip.clone().addScaledVector(dir, Math.cos(a) * L1).addScaledVector(perp, Math.sin(a) * L1);
            placeSeg(g.th, hip, knee); placeSeg(g.sh, knee, foot);
        }
    };

    // ── HUD ──
    hud.innerHTML = `
        <div class="wh-panel wh-climb">
            <div class="wh-route"></div><div class="wh-sub"></div>
            <div class="wh-grade"><span>0.0</span><small>%</small></div>
            <div class="wh-row"><div><b class="wh-elev">–</b>altitude</div><div><b class="wh-togo">–</b><span class="wh-togo-l">to the top</span></div><div><b class="wh-hp">–</b>hairpin</div></div>
            <div class="wh-note" role="status"></div>
        </div>
        <div class="wh-panel wh-profile"><canvas aria-label="Climb profile"></canvas></div>
        <div class="wh-panel wh-tools">
            <button type="button" class="wh-cam">Camera: chase</button>
            <button type="button" class="wh-gps" aria-pressed="false" title="Write this road's GPS track into the saved activity">GPS in activity</button>
        </div>
        <div class="wh-attr"></div>`;
    const $ = sel => hud.querySelector(sel);
    $('.wh-route').textContent = meta.name;
    $('.wh-sub').textContent = `${meta.subtitle || ''} · ${fmtKm(L)} km · ${route.hairpins.length} hairpins`;
    $('.wh-attr').textContent = (meta.attribution || []).join(' · ');
    const CAMS = ['chase', 'side', 'high', 'rider'];
    let camMode = clamp(settings.camera | 0, 0, CAMS.length - 1);
    const camBtn = $('.wh-cam'), gpsBtn = $('.wh-gps');
    camBtn.textContent = `Camera: ${CAMS[camMode]}`;
    camBtn.addEventListener('click', () => { camMode = (camMode + 1) % CAMS.length; camBtn.textContent = `Camera: ${CAMS[camMode]}`; onSettings({ camera: camMode }); });
    const profileCanvas = $('.wh-profile canvas');
    let profileBase = null;
    function drawProfile(s) {
        const dpr = Math.min(devicePixelRatio || 1, 2), r = profileCanvas.getBoundingClientRect();
        const W = Math.max(1, Math.round(r.width * dpr)), H = Math.max(1, Math.round(r.height * dpr));
        if (profileCanvas.width !== W || profileCanvas.height !== H) { profileCanvas.width = W; profileCanvas.height = H; profileBase = null; }
        let lo = Infinity, hi = -Infinity; for (let i = 0; i < N; i += 10) { lo = Math.min(lo, Y[i]); hi = Math.max(hi, Y[i]); }
        lo -= 20; hi += 40;
        const yOf = y => H - (y - lo) / (hi - lo) * H * 0.92;
        if (!profileBase) {
            profileBase = document.createElement('canvas'); profileBase.width = W; profileBase.height = H;
            const b = profileBase.getContext('2d'), grd = b.createLinearGradient(0, 0, 0, H);
            grd.addColorStop(0, 'rgba(255,106,43,.8)'); grd.addColorStop(1, 'rgba(255,106,43,.08)');
            b.beginPath(); b.moveTo(0, H); for (let x = 0; x <= W; x++) b.lineTo(x, yOf(route.elevationAt(x / W * L))); b.lineTo(W, H); b.closePath(); b.fillStyle = grd; b.fill();
            b.fillStyle = 'rgba(255,255,255,.55)'; for (const i of route.hairpins) { const x = i * STEP / L * W; b.fillRect(x, yOf(Y[i]) - 6 * dpr, dpr, 4 * dpr); }
        }
        const g = profileCanvas.getContext('2d'); g.clearRect(0, 0, W, H); g.drawImage(profileBase, 0, 0);
        const x = s / L * W, y = yOf(route.elevationAt(s));
        g.fillStyle = '#fff'; g.beginPath(); g.arc(x, y, 4.5 * dpr, 0, 7); g.fill(); g.strokeStyle = '#ff6a2b'; g.lineWidth = 2 * dpr; g.stroke();
    }

    // ── data source ──
    const bridge = createBridge({ route, gps: !!settings.gps });
    const setGps = on => { settings.gps = on; gpsBtn.setAttribute('aria-pressed', String(on)); bridge.setGps(on); onSettings({ gps: on }); };
    setGps(!!settings.gps);
    gpsBtn.addEventListener('click', () => setGps(!settings.gps));
    if (devSim) import('./devsim.js').then(m => m.startDevSim());

    // ── camera, resize, loop ──
    const camPos = new THREE.Vector3(), camLook = new THREE.Vector3(); let camInit = false;
    function updateCamera(dt, p, fwd) {
        // chase framing keeps the rider in the upper half, clear of the Ride page's bottom panels
        const right = V3(fwd.z, 0, -fwd.x); let want, look = p.clone().add(V3(0, -0.6, 0)).addScaledVector(fwd, 5);
        const mode = CAMS[camMode];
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
        body.rotation.x = st.running && st.power > st.powerTarget * 1.15 && st.grade > 6 ? Math.sin(crank) * 0.03 : 0;
        rider.visible = CAMS[camMode] !== 'rider';
        sun.position.copy(p).addScaledVector(SUN_DIR, 400); sun.target.position.copy(p);
        updateCamera(dt, p, fwd);
        renderer.render(scene, camera);

        if (frames % 6 === 0) {
            const gEl = $('.wh-grade span'), g = st.grade;
            gEl.textContent = (Math.abs(g) < 0.05 ? 0 : g).toFixed(1);
            gEl.parentElement.className = 'wh-grade ' + (g < 3 ? '' : g < 6 ? 'wh-steep-1' : g < 9 ? 'wh-steep-2' : g < 12 ? 'wh-steep-3' : 'wh-steep-4');
            $('.wh-elev').textContent = `${Math.round(route.elevationAt(s)).toLocaleString()} m`;
            $('.wh-togo').textContent = `${fmtKm(st.dir > 0 ? L - s : s)} km`;
            $('.wh-togo-l').textContent = st.dir > 0 ? 'to the top' : 'to the valley';
            let hp = '–'; for (let k = 0; k < route.hairpins.length; k++) if (route.hairpins[k] * STEP > s) { hp = `${route.hairpins.length - k}/${route.hairpins.length}`; break; }
            $('.wh-hp').textContent = st.dir > 0 ? hp : '–';
            $('.wh-note').textContent = !st.connected ? 'Waiting for the Ride page…'
                : st.speedSource !== 'power' ? 'Virtual speed is set to trainer speed: the climb will not slow you down. Set it to power in Settings.'
                : st.workoutOwnsGrade ? 'This workout step sets its own grade.'
                : !st.running ? 'Start the workout to ride the climb.' : '';
        }
        if (frames % 10 === 0) drawProfile(s);

        frames++;
        if (!fpsT) fpsT = now;
        if (now - fpsT > 2500) {   // adaptive resolution: hold ~60 fps on integrated graphics
            stats.fps = frames * 1000 / (now - fpsT); frames = 0; fpsT = now;
            const target = stats.fps < 45 ? Math.max(0.75, pixelRatio - 0.25) : stats.fps > 58 ? Math.min(Math.min(devicePixelRatio || 1, 1.5), pixelRatio + 0.125) : pixelRatio;
            if (target !== pixelRatio) { pixelRatio = target; stats.pixelRatio = target; renderer.setPixelRatio(target); resize(); }
        }
    }

    const api = {
        stats, route, bridge,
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
