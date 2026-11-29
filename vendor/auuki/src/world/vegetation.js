// CATHILL World: forests and verge plants.
//
// Trees are the CC0 Quaternius models in assets/models/trees.glb: Pine_4 / Pine_2 tinted dark
// blue-green as spruce, Pine_5 tinted yellow-green as larch, CommonTree_5 / _3 as broadleaves on the
// valley floor (< ~1,200 m). Three representations, all instanced:
//   - near 3D: the nearest trees around the camera (radius, tree count and triangle budget from the quality level) as InstancedMesh
//     per tree type and sub-mesh, refilled when the camera has moved REFILL_MOVE metres; only the
//     innermost set casts shadows (its own count/triangle budget, none on Low). Leaves and trunks sway a little in the wind.
//   - impostors: every tree type rendered at startup from VIEWS azimuths into one atlas (orthographic
//     camera, render target); every tree is a camera-facing quad picking the nearest view, grouped in
//     IMP_CHUNK chunks that are frustum-culled, thinned and dropped at per-level distances.
//     Near 3D and impostor trees cross-fade with complementary screen-space dither, so there are no
//     holes and no double trees at the boundary.
//   - verge plants: grass tufts and flower clumps on grass land within ~55 m of the camera along the
//     road, rebuilt from deterministic per-road-sample hashes as the camera moves.
// Placement: landcover from the pack, a noisy treeline, slope limit, 9 m off the road centre, denser
// close to the road where it matters most; never on building footprints (+3 m) or side roads (w/2 + 2 m).

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clamp } from './route.js';
import { rng, hash2, vnoise, V3, ROAD_HALF } from './util.js';
import { routePalette } from './catalog.js';

const TREES_URL = new URL('./assets/models/trees.glb', import.meta.url);
const PLANTS_URL = new URL('./assets/models/ground-plants.glb', import.meta.url);

const TYPES = ['Pine_5', 'Pine_4', 'Pine_2', 'CommonTree_5', 'CommonTree_3'];
const LARCH = 0, SPRUCE_A = 1, SPRUCE_B = 2, BROAD_A = 3, BROAD_B = 4;
// budgets and distances come from the quality level (quality.js); these are the allocation maxima
const MAX_CAP_3D = 160, MAX_CAP_SHADOW = 60, REFILL_MOVE = 12, FADE = 12;
const IMP_CHUNK = 1024;
const VIEWS = 8, CELL = 256, PAD = 0.03;
const PLANT_MOVE = 4, CAP_GRASS = 170, CAP_FLOWER = 34;

// species tints (multiplied with the leaf texture): spruce dark blue-green, larch light, broadleaf
const TINT = [[0.9, 0.95, 0.62], [0.54, 0.69, 0.6], [0.57, 0.71, 0.6], [0.62, 0.72, 0.5], [0.58, 0.68, 0.48]];

const DITHER_GLSL = /* glsl */`
float cathillDither(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
`;

export function buildForests(ctx) {
    const { scene, renderer, pack, near, far, groundAt, nearestRoad, route } = ctx;
    // Optional per-route biome (palette.trees, see catalog.js); without it the Alpine mix below.
    const biome = routePalette(ctx.meta, ctx.routeId)?.trees || null;
    const DENS = biome ? clamp(biome.density ?? 1, 0.05, 2) : 1;
    let R3D_MAX, R_SHADOW, CAP_3D, CAP_SHADOW, TRI_3D, TRI_SHADOW, THIN_FROM, CULL_FROM, THIN_KEEP, PLANT_R;
    const uThin = { value: 6000 };
    function applyQuality(q) {
        ({ radius: R3D_MAX, shadowRadius: R_SHADOW, tris: TRI_3D, shadowTris: TRI_SHADOW } = q.trees);
        CAP_3D = Math.min(MAX_CAP_3D, q.trees.cap); CAP_SHADOW = Math.min(MAX_CAP_SHADOW, q.trees.shadowCap);
        ({ thinFrom: THIN_FROM, cullFrom: CULL_FROM, keep: THIN_KEEP } = q.impostors);
        PLANT_R = q.plants.radius; uThin.value = THIN_FROM;
    }
    applyQuality(ctx.quality);
    const r = rng(11);
    const lcAt = (G, lc, x, z) => { const i = Math.round((x - G.x0) / G.sp), j = Math.round((z - G.z0) / G.sp); return (i < 0 || j < 0 || i >= G.nx || j >= G.nz) ? 0 : lc[j * G.nx + i]; };
    const treeLine = (x, z) => 1950 + vnoise(x / 400, z / 400) * 250;
    const slopeAt = (x, z) => Math.abs(groundAt(x + 4, z) - groundAt(x - 4, z)) / 8 + Math.abs(groundAt(x, z + 4) - groundAt(x, z - 4)) / 8;

    // distance-to-road raster over the corridor grid (two-pass chamfer), for denser road edges
    const roadDist = new Float32Array(near.nx * near.nz).fill(1e9);
    for (let i = 0; i < route.N; i++) {
        const gi = Math.round((route.X[i] - near.x0) / near.sp), gj = Math.round((route.Z[i] - near.z0) / near.sp);
        if (gi >= 0 && gj >= 0 && gi < near.nx && gj < near.nz) roadDist[gj * near.nx + gi] = 0;
    }
    {
        const nx = near.nx, nz = near.nz, a = near.sp, b = near.sp * Math.SQRT2;
        for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
            const k = j * nx + i; let v = roadDist[k];
            if (i > 0) v = Math.min(v, roadDist[k - 1] + a);
            if (j > 0) { v = Math.min(v, roadDist[k - nx] + a); if (i > 0) v = Math.min(v, roadDist[k - nx - 1] + b); if (i < nx - 1) v = Math.min(v, roadDist[k - nx + 1] + b); }
            roadDist[k] = v;
        }
        for (let j = nz - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) {
            const k = j * nx + i; let v = roadDist[k];
            if (i < nx - 1) v = Math.min(v, roadDist[k + 1] + a);
            if (j < nz - 1) { v = Math.min(v, roadDist[k + nx] + a); if (i < nx - 1) v = Math.min(v, roadDist[k + nx + 1] + b); if (i > 0) v = Math.min(v, roadDist[k + nx - 1] + b); }
            roadDist[k] = v;
        }
    }
    const roadDistAt = (x, z) => { const i = Math.round((x - near.x0) / near.sp), j = Math.round((z - near.z0) / near.sp); return (i < 0 || j < 0 || i >= near.nx || j >= near.nz) ? 1e9 : roadDist[j * near.nx + i]; };


    // keep-out mask for buildings (footprint + 3 m) and side roads (half width + 2 m, tunnels skipped):
    // one bit per 4 m cell over the backdrop extent, so the per-tree test is a single lookup
    const BM = 4, bx0 = far.x0, bz0 = far.z0, bnx = Math.ceil(far.nx * far.sp / BM) + 1, bnz = Math.ceil(far.nz * far.sp / BM) + 1;
    const blockBits = new Uint8Array((bnx * bnz + 7) >> 3);
    const markCells = (minX, minZ, maxX, maxZ, test) => {
        const i0 = Math.max(0, Math.floor((minX - bx0) / BM)), i1 = Math.min(bnx - 1, Math.ceil((maxX - bx0) / BM));
        const j0 = Math.max(0, Math.floor((minZ - bz0) / BM)), j1 = Math.min(bnz - 1, Math.ceil((maxZ - bz0) / BM));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
            if (!test(bx0 + i * BM, bz0 + j * BM)) continue;
            const k = j * bnx + i; blockBits[k >> 3] |= 1 << (k & 7);
        }
    };
    const segD2 = (px, pz, ax, az, bx, bz) => {
        const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz, t = l2 > 0 ? clamp(((px - ax) * dx + (pz - az) * dz) / l2, 0, 1) : 0;
        return (px - ax - t * dx) ** 2 + (pz - az - t * dz) ** 2;
    };
    for (const b of ctx.meta.buildings || []) {
        const q = b.p; if (!q || q.length < 6) continue;
        let minX = 1e9, minZ = 1e9, maxX = -1e9, maxZ = -1e9;
        for (let k = 0; k < q.length; k += 2) { minX = Math.min(minX, q[k]); maxX = Math.max(maxX, q[k]); minZ = Math.min(minZ, q[k + 1]); maxZ = Math.max(maxZ, q[k + 1]); }
        const C = 3 + BM * 0.5;
        markCells(minX - C, minZ - C, maxX + C, maxZ + C, (x, z) => {
            let inside = false, d2 = 1e18;
            for (let k = 0, m = q.length - 2; k < q.length; m = k, k += 2) {
                const ax = q[m], az = q[m + 1], cx = q[k], cz = q[k + 1];
                if ((az > z) !== (cz > z) && x < (cx - ax) * (z - az) / (cz - az) + ax) inside = !inside;
                d2 = Math.min(d2, segD2(x, z, ax, az, cx, cz));
            }
            return inside || d2 < C * C;
        });
    }
    for (const rd of ctx.meta.roads || []) {
        if (rd.t || !rd.p) continue;
        const C = (rd.w || 4) / 2 + 2 + BM * 0.5, q = rd.p;
        for (let k = 0; k + 3 < q.length; k += 2) {
            const ax = q[k], az = q[k + 1], cx = q[k + 2], cz = q[k + 3];
            markCells(Math.min(ax, cx) - C, Math.min(az, cz) - C, Math.max(ax, cx) + C, Math.max(az, cz) + C, (x, z) => segD2(x, z, ax, az, cx, cz) < C * C);
        }
    }
    const blocked = (x, z) => {
        const i = Math.round((x - bx0) / BM), j = Math.round((z - bz0) / BM);
        if (i < 0 || j < 0 || i >= bnx || j >= bnz) return false;
        const k = j * bnx + i; return (blockBits[k >> 3] >> (k & 7)) & 1;
    };

    // ── placement ──
    const P = { x: [], y: [], z: [], s: [], sy: [], rot: [], type: [], col: [], near: [] };
    const place = (x, z, y, scale, type, isNear) => {
        const v = 0.86 + r() * 0.26; let t = TINT[type];
        if (biome) {
            const bt = type >= BROAD_A ? biome.broadTint : biome.coniferTint;
            if (Array.isArray(bt)) t = [t[0] * bt[0], t[1] * bt[1], t[2] * bt[2]];
            // parks: oak, elm and maple read as varied greens, from yellowish to deep blue-green
            if (biome.varied && type >= BROAD_A) { const u = r(); t = [t[0] * (0.82 + 0.4 * u), t[1] * (0.9 + 0.2 * r()), t[2] * (1.1 - 0.35 * u)]; }
        }
        P.x.push(x); P.y.push(y - 0.3); P.z.push(z); P.s.push(scale); P.sy.push(scale * (0.9 + r() * 0.22)); P.rot.push(r() * Math.PI * 2);
        P.type.push(type); P.col.push(t[0] * v, t[1] * v * (0.97 + r() * 0.06), t[2] * v); P.near.push(isNear);
    };
    const species = (x, z, y, broadOk = true) => {
        if (biome) {   // per-route mix: broadleaf share below broadBelow, conifers above (larch only if allowed)
            const below = y < (biome.broadBelow ?? 1e9);
            if (below && r() < (biome.broadleaf ?? 0.5)) return r() < 0.5 ? BROAD_A : BROAD_B;
            if (biome.larch !== false && r() < clamp((y - 1300) / 650, 0.1, 0.5)) return LARCH;
            return r() < 0.55 ? SPRUCE_A : SPRUCE_B;
        }
        if (broadOk && y < 1200 && vnoise(x / 170 + 3.1, z / 170) < 0.5 - clamp((y - 950) / 500, 0, 0.3) && r() < 0.6) return r() < 0.5 ? BROAD_A : BROAD_B;
        const larchP = clamp((y - 1300) / 650, 0.1, 0.5);
        const u = r(); return u < larchP ? LARCH : u < larchP + (1 - larchP) * 0.55 ? SPRUCE_A : SPRUCE_B;
    };
    const sizeFor = (type, y, tl) => {
        const fit = clamp((tl - y) / 260, 0.45, 1);    // smaller towards the treeline
        let base = type === LARCH ? 1.35 + r() * 0.5 : type >= BROAD_A ? 1.0 + r() * 0.4 : 1.45 + r() * 0.6;
        if (biome?.scrub && type >= BROAD_A && r() < biome.scrub) base = 0.4 + r() * 0.3;   // chaparral: low rounded scrub
        return base * fit;
    };
    const tryTree = (x, z, c, isNear) => {
        const y = groundAt(x, z), tl = treeLine(x, z);
        if (y > tl || slopeAt(x, z) > 1.1) return;
        if (blocked(x, z) || nearestRoad(x, z, 9).i >= 0) return;
        if (c === 4 && !biome) { place(x, z, y, 1.0 + r() * 0.4, r() < 0.5 ? BROAD_A : BROAD_B, isNear); return; }
        const type = species(x, z, y);
        const sc = c === 7 ? 0.45 + r() * 0.35 : c === 0 || c === 5 ? sizeFor(type, y, tl) * 0.85 : sizeFor(type, y, tl);
        place(x, z, y, sc, type, isNear);
    };
    const SP = 11;   // corridor: one candidate per 11 m cell
    for (let z = near.z0; z < near.z1; z += SP) for (let x = near.x0; x < near.x1; x += SP) {
        const jx = x + (r() - 0.5) * SP, jz = z + (r() - 0.5) * SP;
        const c = lcAt(near, pack.data.nearLC, jx, jz);
        const p = (c === 1 ? 0.8 : c === 7 ? 0.18 : c === 0 ? 0.014 : c === 5 ? 0.01 : c === 4 ? 0.025 : 0) * DENS;
        if (r() > p) continue;
        tryTree(jx, jz, c, true);
    }
    // extra candidates close to the road, so forest edges along it read as closed forest
    const SP2 = 6.5;
    for (let z = near.z0; z < near.z1; z += SP2) for (let x = near.x0; x < near.x1; x += SP2) {
        const rd = roadDistAt(x, z); if (rd > 150) continue;
        const jx = x + (r() - 0.5) * SP2, jz = z + (r() - 0.5) * SP2;
        const c = lcAt(near, pack.data.nearLC, jx, jz);
        const p = (c === 1 ? (rd < 45 ? 0.7 : 0.4) : c === 7 ? 0.1 : 0) * DENS;
        if (r() > p) continue;
        tryTree(jx, jz, c, true);
    }
    const FSP = 33;  // backdrop outside the corridor
    for (let z = far.z0; z < far.z1; z += FSP) for (let x = far.x0; x < far.x1; x += FSP) {
        const jx = x + (r() - 0.5) * FSP, jz = z + (r() - 0.5) * FSP;
        if (near.contains(jx, jz)) continue;
        const c = lcAt(far, pack.data.farLC, jx, jz);
        if (c !== 1 || r() > 0.85 * DENS) continue;
        const y = far.at(jx, jz), tl = treeLine(jx, jz); if (y > tl || blocked(jx, jz)) continue;
        const type = species(jx, jz, y); place(jx, jz, y, sizeFor(type, y, tl) * 1.15, type, false);
    }
    const total = P.x.length;
    const TX = Float32Array.from(P.x), TY = Float32Array.from(P.y), TZ = Float32Array.from(P.z), TS = Float32Array.from(P.s), TSY = Float32Array.from(P.sy);
    const TR = Float32Array.from(P.rot), TT = Uint8Array.from(P.type), TC = Float32Array.from(P.col);

    // spatial index for the near 3D window (corridor trees only)
    const GC = 64, grid = new Map(), gk = (a, b) => a * 65536 + b;
    for (let i = 0; i < total; i++) {
        if (!P.near[i]) continue;
        const k = gk(Math.floor(TX[i] / GC) + 32768, Math.floor(TZ[i] / GC) + 32768);
        let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(i);
    }
    // impostor chunks, each shuffled so a prefix is a uniform thinned subset
    const chunks = new Map();
    for (let i = 0; i < total; i++) {
        const k = `${Math.floor(TX[i] / IMP_CHUNK)},${Math.floor(TZ[i] / IMP_CHUNK)}`;
        let a = chunks.get(k); if (!a) chunks.set(k, a = []); a.push(i);
    }
    for (const a of chunks.values()) for (let k = a.length - 1; k > 0; k--) { const j = Math.floor(r() * (k + 1)); [a[k], a[j]] = [a[j], a[k]]; }
    console.log(`CATHILL World: ${total} trees in ${chunks.size} chunks`);
    const triOf = [];   // triangles per tree type (3D), filled when the models load

    // ── shared uniforms and state ──
    const uTime = { value: 0 }, uR3d = { value: 0 };
    const stats = { total, chunks: chunks.size, near3d: 0, shadow3d: 0, r3d: 0, plants: 0 };
    let ready = false, plantsReady = false, lastCx = 1e9, lastCz = 1e9, lastPx = 1e9, lastPz = 1e9;
    const impostors = [], sets = [];   // sets[type] = { inner: [bark, leaf], outer: [bark, leaf] }
    let plantMeshes = null;

    // ── tree assets → 3D instanced meshes + impostor atlas ──
    const loader = new GLTFLoader();
    loader.load(TREES_URL.href, gltf => {
        try { buildTrees(gltf); ready = true; }
        catch (e) { console.warn('CATHILL World: trees failed', e); }
    }, undefined, e => console.warn('CATHILL World: trees unavailable', e));
    loader.load(PLANTS_URL.href, gltf => {
        try { buildPlants(gltf); plantsReady = true; }
        catch (e) { console.warn('CATHILL World: plants failed', e); }
    }, undefined, e => console.warn('CATHILL World: plants unavailable', e));

    // Geometry parts of one named model: [{ geometry, material }] in model space, colours as vec3.
    function modelParts(root, name) {
        const node = root.getObjectByName(name), out = [];
        node.updateMatrixWorld(true);
        const inv = new THREE.Matrix4().copy(node.matrixWorld).invert();
        node.traverse(o => {
            if (!o.isMesh) return;
            const g = o.geometry.clone(); g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
            const c = g.attributes.color;
            if (c && c.itemSize === 4) {
                const a = new Float32Array(c.count * 3);
                for (let i = 0; i < c.count; i++) { a[i * 3] = c.getX(i); a[i * 3 + 1] = c.getY(i); a[i * 3 + 2] = c.getZ(i); }
                g.setAttribute('color', new THREE.BufferAttribute(a, 3));
            }
            out.push({ geometry: g, material: o.material });
        });
        return out;
    }
    function windAndFade(mat, key, fade = true) {
        mat.onBeforeCompile = sh => {
            sh.uniforms.uTime = uTime; sh.uniforms.uR3d = uR3d;
            sh.vertexShader = 'uniform float uTime;\nuniform float uR3d;\nvarying float vFade;\n' + sh.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
                vec3 iO = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
                float hh = max(position.y, 0.0), ph = iO.x * 0.071 + iO.z * 0.053;
                transformed.x += (sin(uTime * 1.3 + ph) * 0.7 + sin(uTime * 2.9 + ph * 1.7) * 0.3) * 0.0026 * hh * hh;
                transformed.z += sin(uTime * 1.1 + ph * 1.3) * 0.0015 * hh * hh;
                vFade = smoothstep(uR3d - ${FADE.toFixed(1)}, uR3d, distance(iO.xz, cameraPosition.xz));`);
            sh.fragmentShader = 'varying float vFade;\n' + DITHER_GLSL + sh.fragmentShader.replace('void main() {', `void main() {
                ${fade ? 'if (cathillDither(gl_FragCoord.xy) < vFade) discard;' : ''}`);
        };
        mat.customProgramCacheKey = () => key;
        return mat;
    }

    function buildTrees(gltf) {
        const models = TYPES.map(n => modelParts(gltf.scene, n));
        for (const parts of models) for (const p of parts) {   // broadleaf bark: less red, more grey-brown
            if (!/bark/i.test(p.material.name) || !p.geometry.attributes.color) continue;
            const c = p.geometry.attributes.color;
            for (let i = 0; i < c.count; i++) c.setXYZ(i, c.getX(i) * 0.62, c.getY(i) * 0.72, c.getZ(i) * 0.85);
        }
        // conifer trunks: the modelled bark (0.5–2.9k triangles, hidden under the crown) becomes a
        // straight tapered spruce trunk of 14 triangles using the same bark material
        models.forEach((parts, t) => {
            if (t > SPRUCE_B) return;
            const bark = parts.find(p => /bark/i.test(p.material.name)); if (!bark) return;
            const leaf = parts.find(p => p !== bark); leaf.geometry.computeBoundingBox();
            const top = leaf.geometry.boundingBox.max.y * 0.8, g = new THREE.CylinderGeometry(0.035, 0.24, top + 0.3, 7, 1, true);
            g.translate(0, (top - 0.3) / 2, 0);
            const n = g.attributes.position.count, c = new Float32Array(n * 3);
            for (let i = 0; i < n; i++) c.set([0.27, 0.31, 0.37], i * 3);   // pulls the red-brown bark map towards grey-brown spruce bark
            g.setAttribute('color', new THREE.BufferAttribute(c, 3));
            bark.geometry = g;
        });
        models.forEach((parts, t) => { triOf[t] = parts.reduce((a, p) => a + (p.geometry.index ? p.geometry.index.count : p.geometry.attributes.position.count) / 3, 0); });
        // per-type extents for impostor quads: x = half width, y = min y, z = height
        const sizes = models.map(parts => {
            let rr = 0, y0 = 1e9, y1 = -1e9;
            for (const { geometry: g } of parts) { const p = g.attributes.position; for (let i = 0; i < p.count; i++) { rr = Math.max(rr, Math.hypot(p.getX(i), p.getZ(i))); y0 = Math.min(y0, p.getY(i)); y1 = Math.max(y1, p.getY(i)); } }
            return new THREE.Vector4(rr, y0, y1 - y0, 0);
        });
        const lambertCache = new Map();
        const lambertFor = src => {
            if (lambertCache.has(src)) return lambertCache.get(src);
            const leafy = src.alphaTest > 0 && !/bark/i.test(src.name);
            const m = windAndFade(new THREE.MeshLambertMaterial({ map: src.map, vertexColors: true, alphaTest: leafy ? 0.42 : 0, side: leafy ? THREE.DoubleSide : THREE.FrontSide }), 'cathill-tree-' + (leafy ? 'leaf' : 'bark'));
            m.userData.leafy = leafy;
            const out = { m, depth: leafy ? new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: src.map, alphaTest: 0.42, side: THREE.DoubleSide }) : null };
            lambertCache.set(src, out); return out;
        };
        // near 3D sets
        models.forEach((parts, t) => {
            const mk = (cap, shadow) => {
                const shared = { matrix: null, color: null };
                return parts.map(({ geometry, material }) => {
                    const { m, depth } = lambertFor(material);
                    const im = new THREE.InstancedMesh(geometry, m, cap); im.count = 0;
                    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
                    if (shared.matrix) im.instanceMatrix = shared.matrix; else shared.matrix = im.instanceMatrix;
                    if (m.userData.leafy) {
                        if (!shared.color) { im.setColorAt(0, new THREE.Color(1, 1, 1)); im.instanceColor.setUsage(THREE.DynamicDrawUsage); shared.color = im.instanceColor; }
                        else im.instanceColor = shared.color;
                        if (depth) im.customDepthMaterial = depth;
                    }
                    im.castShadow = shadow; im.receiveShadow = true; im.visible = false;
                    scene.add(im); return im;
                });
            };
            sets[t] = { inner: mk(MAX_CAP_SHADOW, true), outer: mk(MAX_CAP_3D, false) };
        });
        // impostor atlas: VIEWS azimuths × tree types, rendered unlit (albedo × vertex colour)
        const atlas = new THREE.WebGLRenderTarget(VIEWS * CELL, TYPES.length * CELL, {
            colorSpace: THREE.SRGBColorSpace, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, depthBuffer: true,
        });
        atlas.texture.generateMipmaps = false;   // build the mip chain once, after the last view
        const bakeScene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
        const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevColor = new THREE.Color(), prevAlpha = renderer.getClearAlpha();
        renderer.getClearColor(prevColor);
        renderer.setRenderTarget(atlas); renderer.setClearColor(0x34452a, 0); renderer.clear(); renderer.autoClear = false;
        const basic = new Map();
        models.forEach((parts, t) => {
            const g = new THREE.Group();
            for (const { geometry, material } of parts) {
                if (!basic.has(material)) basic.set(material, new THREE.MeshBasicMaterial({ map: material.map, vertexColors: true, alphaTest: material.alphaTest > 0 && !/bark/i.test(material.name) ? 0.42 : 0, side: THREE.DoubleSide }));
                g.add(new THREE.Mesh(geometry, basic.get(material)));
            }
            bakeScene.add(g);
            const s = sizes[t];
            Object.assign(cam, { left: -s.x, right: s.x, bottom: s.y, top: s.y + s.z }); cam.updateProjectionMatrix();
            for (let k = 0; k < VIEWS; k++) {
                const th = k / VIEWS * Math.PI * 2;
                cam.position.set(Math.sin(th) * 60, 0, Math.cos(th) * 60); cam.lookAt(0, 0, 0);
                atlas.viewport.set((k + PAD) * CELL, (t + PAD) * CELL, CELL * (1 - 2 * PAD), CELL * (1 - 2 * PAD));
                renderer.setRenderTarget(atlas);
                renderer.render(bakeScene, cam);
            }
            bakeScene.remove(g);
        });
        atlas.viewport.set(0, 0, VIEWS * CELL, TYPES.length * CELL);
        atlas.texture.generateMipmaps = true; renderer.setRenderTarget(atlas); renderer.render(bakeScene, cam);   // empty scene: only triggers the mipmaps
        renderer.setRenderTarget(prevTarget); renderer.autoClear = prevAuto; renderer.setClearColor(prevColor, prevAlpha);
        for (const m of basic.values()) m.dispose();

        // impostor material: Lambert with a billboarding vertex stage and fake rounded normals
        const impMat = new THREE.MeshLambertMaterial({ map: atlas.texture, alphaTest: 0.38, side: THREE.DoubleSide });
        impMat.onBeforeCompile = sh => {
            sh.uniforms.uR3d = uR3d; sh.uniforms.uThin = uThin; sh.uniforms.uTypeSize = { value: sizes }; sh.uniforms.uAtlasSize = { value: new THREE.Vector2(VIEWS * CELL, TYPES.length * CELL) };
            sh.vertexShader = `uniform float uR3d;\nuniform float uThin;\nuniform vec4 uTypeSize[${TYPES.length}];\nattribute vec2 aInfo;\nvarying float vFade;\n` + sh.vertexShader
                .replace('#include <uv_vertex>', `#include <uv_vertex>
                    vec3 iPos = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
                    float iSx = length(instanceMatrix[0].xyz), iSy = length(instanceMatrix[1].xyz);
                    float camD = distance(iPos.xz, cameraPosition.xz);
                    float grow = 1.0 + 0.5 * smoothstep(uThin - 600.0, uThin + 1500.0, camD);
                    vec2 tc = cameraPosition.xz - iPos.xz; tc /= max(length(tc), 1e-3);
                    vec3 bbRight = vec3(tc.y, 0.0, -tc.x);
                    int ty = int(aInfo.y + 0.5);
                    vec4 sz = uTypeSize[ty];
                    float az = atan(tc.x, tc.y) - aInfo.x;
                    float kv = mod(floor(az / ${(Math.PI * 2 / VIEWS).toFixed(6)} + 0.5), ${VIEWS.toFixed(1)});
                    vec3 bbWorld = iPos + bbRight * (uv.x * 2.0 - 1.0) * sz.x * iSx * grow + vec3(0.0, (sz.y + uv.y * sz.z) * iSy * grow, 0.0);
                    vMapUv = vec2((kv + ${PAD} + uv.x * ${1 - 2 * PAD}) / ${VIEWS.toFixed(1)}, (float(ty) + ${PAD} + uv.y * ${1 - 2 * PAD}) / ${TYPES.length.toFixed(1)});
                    vFade = smoothstep(uR3d - ${FADE.toFixed(1)}, uR3d, camD);
                    vec3 fakeN = normalize(vec3(tc.x, 0.0, tc.y) * 0.45 + bbRight * (uv.x * 2.0 - 1.0) * 0.55 + vec3(0.0, 0.55 + uv.y * 0.25, 0.0));`)
                .replace('#include <defaultnormal_vertex>', 'vec3 transformedNormal = normalize((viewMatrix * vec4(fakeN, 0.0)).xyz);')
                .replace('#include <project_vertex>', 'vec4 mvPosition = viewMatrix * vec4(bbWorld, 1.0);\ngl_Position = projectionMatrix * mvPosition;')
                .replace('#include <worldpos_vertex>', 'vec4 worldPosition = vec4(bbWorld, 1.0);');
            sh.fragmentShader = 'uniform vec2 uAtlasSize;\nvarying float vFade;\n' + DITHER_GLSL + sh.fragmentShader
                .replace('void main() {', 'void main() {\nif (cathillDither(gl_FragCoord.xy) >= vFade) discard;')
                .replace('#include <alphatest_fragment>', `
                    vec2 dUx = dFdx(vMapUv * uAtlasSize), dUy = dFdy(vMapUv * uAtlasSize);
                    float lod = max(0.0, 0.5 * log2(max(dot(dUx, dUx), dot(dUy, dUy))));
                    diffuseColor.a *= 1.0 + lod * 0.28;
                    if (diffuseColor.a < alphaTest) discard;`);
        };
        impMat.customProgramCacheKey = () => 'cathill-impostor';
        const quad = new THREE.BufferGeometry();
        const maxW = Math.max(...sizes.map(s => s.x)) * 2.4, maxH = Math.max(...sizes.map(s => s.y + s.z)) * 2.4;   // bounds only (shader places the corners)
        quad.setAttribute('position', new THREE.Float32BufferAttribute([-maxW, 0, -maxW, maxW, 0, -maxW, maxW, maxH, maxW, -maxW, maxH, maxW], 3));
        quad.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
        quad.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
        quad.setIndex([0, 1, 2, 0, 2, 3]);
        const m4 = new THREE.Matrix4(), cc = new THREE.Color();
        for (const [key, list] of chunks) {
            const [bi, bj] = key.split(',').map(Number), cx = (bi + 0.5) * IMP_CHUNK, cz = (bj + 0.5) * IMP_CHUNK;
            const g = new THREE.BufferGeometry();
            g.setAttribute('position', quad.attributes.position); g.setAttribute('uv', quad.attributes.uv); g.setAttribute('normal', quad.attributes.normal); g.setIndex(quad.index);
            const info = new Float32Array(list.length * 2);
            const im = new THREE.InstancedMesh(g, impMat, list.length);
            list.forEach((i, k) => {
                m4.makeScale(TS[i], TSY[i], TS[i]).setPosition(TX[i] - cx, TY[i], TZ[i] - cz); im.setMatrixAt(k, m4);
                cc.setRGB(TC[i * 3], TC[i * 3 + 1], TC[i * 3 + 2]); im.setColorAt(k, cc);
                info[k * 2] = TR[i]; info[k * 2 + 1] = TT[i];
            });
            g.setAttribute('aInfo', new THREE.InstancedBufferAttribute(info, 2));
            im.position.set(cx, 0, cz); im.updateMatrixWorld(); im.computeBoundingSphere();
            im.castShadow = false; im.receiveShadow = false;
            im.userData = { cx, cz, full: list.length };
            scene.add(im); impostors.push(im);
        }
    }

    // ── near 3D refill ──
    const q4 = new THREE.Quaternion(), sc = new THREE.Vector3(), ps = new THREE.Vector3(), mm = new THREE.Matrix4(), up = V3(0, 1, 0), col = new THREE.Color();
    const cand = [];
    function refill(cx, cz) {
        cand.length = 0;
        const R = R3D_MAX + REFILL_MOVE + 4, R2 = R * R, g0 = Math.floor((cx - R) / GC), g1 = Math.floor((cx + R) / GC), h0 = Math.floor((cz - R) / GC), h1 = Math.floor((cz + R) / GC);
        for (let a = g0; a <= g1; a++) for (let b = h0; b <= h1; b++) {
            const arr = grid.get(gk(a + 32768, b + 32768)); if (!arr) continue;
            for (const i of arr) { const d2 = (TX[i] - cx) ** 2 + (TZ[i] - cz) ** 2; if (d2 < R2) cand.push(d2, i); }
        }
        const idx = []; for (let k = 0; k < cand.length; k += 2) idx.push(k);
        idx.sort((p, q) => cand[p] - cand[q]);
        // nearest first, until the tree count or the triangle budget runs out (broadleaves cost more)
        let n = 0, tris = 0, shTris = 0;
        while (n < idx.length && n < CAP_3D) { const t = triOf[TT[cand[idx[n] + 1]]] || 0; if (tris + t > TRI_3D) break; tris += t; n++; }
        uR3d.value = n < idx.length ? Math.max(20, Math.sqrt(cand[idx[n - 1]]) - REFILL_MOVE - 2) : R3D_MAX;
        const counts = sets.map(() => ({ inner: 0, outer: 0 }));
        let inner = 0;
        for (let k = 0; k < n; k++) {
            const i = cand[idx[k] + 1], t = TT[i], d = Math.sqrt(cand[idx[k]]);
            const which = d < R_SHADOW && inner < CAP_SHADOW && shTris + triOf[t] <= TRI_SHADOW ? 'inner' : 'outer';
            if (which === 'inner') { inner++; shTris += triOf[t]; }
            const meshes = sets[t][which], slot = counts[t][which]++;
            q4.setFromAxisAngle(up, TR[i]); sc.set(TS[i], TSY[i], TS[i]); ps.set(TX[i], TY[i], TZ[i]);
            mm.compose(ps, q4, sc);
            for (const im of meshes) { im.setMatrixAt(slot, mm); }
            col.setRGB(TC[i * 3], TC[i * 3 + 1], TC[i * 3 + 2]);
            const leaf = meshes.find(m => m.instanceColor); if (leaf) leaf.setColorAt(slot, col);
        }
        sets.forEach((s, t) => {
            for (const which of ['inner', 'outer']) {
                const c = counts[t][which];
                for (const im of s[which]) {
                    im.count = c; im.visible = c > 0;
                    if (c) { im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; im.computeBoundingSphere(); }
                }
            }
        });
        stats.near3d = n; stats.shadow3d = inner; stats.r3d = uR3d.value;
        stats.tris3d = 0; for (let k = 0; k < n; k++) stats.tris3d += triOf[TT[cand[idx[k] + 1]]] || 0;
    }

    // ── verge plants ──
    const RH = 24, rhash = new Map(), rk = (a, b) => a * 65536 + b;
    for (let i = 0; i < route.N; i += 2) {
        const k = rk(Math.floor(route.X[i] / RH) + 32768, Math.floor(route.Z[i] / RH) + 32768);
        let a = rhash.get(k); if (!a) rhash.set(k, a = []); a.push(i);
    }
    function buildPlants(gltf) {
        const mk = (name, cap) => modelParts(gltf.scene, name).map(({ geometry, material }) => {
            const leafy = material.alphaTest > 0;
            const m = new THREE.MeshLambertMaterial({ map: material.map, vertexColors: true, alphaTest: leafy ? 0.3 : 0, side: THREE.DoubleSide });
            const im = new THREE.InstancedMesh(geometry, m, cap); im.count = 0; im.visible = false;
            im.instanceMatrix.setUsage(THREE.DynamicDrawUsage); im.receiveShadow = true; im.castShadow = false;
            scene.add(im); return im;
        });
        plantMeshes = { grass: mk('Grass_Common_Tall', CAP_GRASS), flower: mk('Flower_3_Group', CAP_FLOWER) };
        for (const g of [plantMeshes.grass, plantMeshes.flower]) for (let k = 1; k < g.length; k++) g[k].instanceMatrix = g[0].instanceMatrix;
    }
    const plantCand = [];
    function refillPlants(cam, fx, fz) {
        plantCand.length = 0;
        const cx = cam.position.x, cz = cam.position.z, R = PLANT_R;
        const a0 = Math.floor((cx - R) / RH), a1 = Math.floor((cx + R) / RH), b0 = Math.floor((cz - R) / RH), b1 = Math.floor((cz + R) / RH);
        for (let a = a0; a <= a1; a++) for (let b = b0; b <= b1; b++) {
            const arr = rhash.get(rk(a + 32768, b + 32768)); if (!arr) continue;
            for (const i of arr) {
                const nx = route.TZ[i], nz = -route.TX[i];
                for (let k = 0; k < 10; k++) {
                    const h = hash2(i * 13 + k, 7), side = k & 1 ? 1 : -1;
                    if (h > 0.85) continue;
                    const off = ROAD_HALF + 1.1 + hash2(i * 13 + k, 11) ** 1.6 * 13, along = (hash2(i * 13 + k, 17) - 0.5) * 4;
                    const x = route.X[i] + nx * off * side + route.TX[i] * along, z = route.Z[i] + nz * off * side + route.TZ[i] * along;
                    const dx = x - cx, dz = z - cz, d2 = dx * dx + dz * dz;
                    if (d2 > R * R || dx * fx + dz * fz < -8) continue;
                    const c = lcAt(near, pack.data.nearLC, x, z); if (c === 2 || c === 3 || c === 6 || (c === 1 && h > 0.4)) continue;   // grassy verges, sparser under forest
                    plantCand.push({ d2, x, z, h, i, k });
                }
            }
        }
        plantCand.sort((p, q) => p.d2 - q.d2);
        let ng = 0, nf = 0;
        for (const p of plantCand) {
            const flower = hash2(p.i * 13 + p.k, 23) < 0.16;
            if (flower ? nf >= CAP_FLOWER : ng >= CAP_GRASS) continue;
            if (blocked(p.x, p.z) || nearestRoad(p.x, p.z, ROAD_HALF + 0.9).i >= 0) continue;   // houses, side roads, another switchback
            const y = groundAt(p.x, p.z), s = flower ? 0.22 + p.h * 0.18 : 0.34 + p.h * 0.32;
            q4.setFromAxisAngle(up, hash2(p.i, p.k) * 6.283); sc.set(s, s * (0.8 + hash2(p.k, p.i) * 0.4), s); ps.set(p.x, y - 0.04, p.z);
            mm.compose(ps, q4, sc);
            if (flower) plantMeshes.flower[0].setMatrixAt(nf++, mm); else plantMeshes.grass[0].setMatrixAt(ng++, mm);
            if (ng >= CAP_GRASS && nf >= CAP_FLOWER) break;
        }
        for (const [g, n] of [[plantMeshes.grass, ng], [plantMeshes.flower, nf]]) for (const im of g) {
            im.count = n; im.visible = n > 0; im.instanceMatrix.needsUpdate = true; if (n) im.computeBoundingSphere();
        }
        stats.plants = ng + nf;
    }

    const camDir = new THREE.Vector3();
    function update(camera, dt) {
        uTime.value += dt;
        if (!ready) return;
        if (stats.hide !== undefined) {   // diagnostics: hide a layer ('3d', 'imp', 'plants', 'all') to measure its cost
            const h = stats.hide;
            for (const im of impostors) im.visible = !(h === 'imp' || h === 'all') && im.count > 0;
            for (const s of sets) for (const im of [...s.inner, ...s.outer]) im.visible = !(h === '3d' || h === 'all') && im.count > 0;
            if (plantMeshes) for (const im of [...plantMeshes.grass, ...plantMeshes.flower]) im.visible = !(h === 'plants' || h === 'all') && im.count > 0;
            return;
        }
        const cx = camera.position.x, cz = camera.position.z;
        if ((cx - lastCx) ** 2 + (cz - lastCz) ** 2 > REFILL_MOVE * REFILL_MOVE) { lastCx = cx; lastCz = cz; refill(cx, cz); }
        for (const im of impostors) {
            const u = im.userData, d = Math.max(0, Math.hypot(u.cx - cx, u.cz - cz) - IMP_CHUNK * 0.7);
            const n = d > CULL_FROM ? 0 : d > THIN_FROM ? Math.max(1, Math.round(u.full * THIN_KEEP)) : u.full;
            im.count = n; im.visible = n > 0;
        }
        if (plantsReady && (cx - lastPx) ** 2 + (cz - lastPz) ** 2 > PLANT_MOVE * PLANT_MOVE) {
            lastPx = cx; lastPz = cz;
            camera.getWorldDirection(camDir); const l = Math.hypot(camDir.x, camDir.z) || 1;
            refillPlants(camera, camDir.x / l, camDir.z / l);
        }
    }

    globalThis.__cathillForest = stats;   // diagnostics
    (ctx.onQuality ||= []).push((level, q) => { applyQuality(q); lastCx = lastCz = lastPx = lastPz = 1e9; });
    return { total, chunks: chunks.size, stats, update };
}
