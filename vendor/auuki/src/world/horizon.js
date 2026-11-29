// CATHILL World: the distant panorama. A coarse ~120 km heightfield from the pack's optional
// "horizonH" section (built by scripts/build-route.js), drawn as one low-poly mesh beyond the far
// grid, so the famous skylines (La Meije, the Alps from the Ventoux, the Ortler) rise out of the
// haze instead of fog and sky.
//
// Cheap by design: one draw call, ≤ ~60k triangles, vertex colours by altitude and slope under
// Lambert lighting, no shadows. The shared height-haze fog chunk (sky.js) blends it into the sky,
// with a lighter density than nearby ground so the skyline reads on a clear day. Where the far
// grid exists the mesh has a hole, and the ring of cells straddling its edge is sunk under it.

import { heightGrid } from './route.js';
import { srgb, sstep } from './util.js';

const R_EARTH = 6371000, REFRACTION = 0.13;   // standard terrestrial refraction
const HAZE = 0.6;                              // fog density relative to nearby ground

export function buildHorizon({ THREE, scene, pack, meta, far }) {
    if (!meta.horizon || !pack.data.horizonH) return null;   // older packs: no panorama
    const G = heightGrid(meta.horizon, pack.data.horizonH, meta.height);
    const { nx, sp, x0, z0 } = G;
    const cells = (nx - 1) - ((nx - 1) % 2);                  // even cell count, so stride 2 tiles exactly
    const n = cells + 1;
    const cx = (far.x0 + far.x1) / 2, cz = (far.z0 + far.z1) / 2;
    const at = (i, j) => G.h[j * nx + i];

    // Full resolution within R1 of the route, every other vertex beyond (8×8-cell blocks).
    const B = 8, nb = Math.ceil(cells / B), R1 = 34000;
    const stride = new Uint8Array(nb * nb);
    for (let bj = 0; bj < nb; bj++) for (let bi = 0; bi < nb; bi++) {
        const x = x0 + (bi + 0.5) * B * sp, z = z0 + (bj + 0.5) * B * sp;
        stride[bj * nb + bi] = Math.hypot(x - cx, z - cz) < R1 ? 1 : 2;
    }
    const strideAt = (i, j) => stride[Math.min(nb - 1, (j / B) | 0) * nb + Math.min(nb - 1, (i / B) | 0)];

    // Heights for the mesh: odd vertices on the edge of a coarse block follow the coarse edge, so
    // fine and coarse blocks meet without cracks; Earth curvature drops the far side; the ring
    // under the far grid is sunk below it.
    const inFar = (x, z, inset) => far.contains(x, z, inset);
    const Hm = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        let h = at(i, j);
        const touchesCoarse = [[i, j], [i - 1, j], [i, j - 1], [i - 1, j - 1]].some(([a, b]) => a >= 0 && b >= 0 && a < cells && b < cells && strideAt(a, b) === 2);
        if (touchesCoarse && (i % 2 || j % 2)) {
            if (i % 2 && j % 2) h = (at(i - 1, j - 1) + at(i + 1, j + 1)) / 2;   // diagonal of a coarse quad
            else if (i % 2) h = (at(i - 1, j) + at(i + 1, j)) / 2;
            else h = (at(i, j - 1) + at(i, j + 1)) / 2;
        }
        const x = x0 + i * sp, z = z0 + j * sp, d = Math.hypot(x - cx, z - cz);
        h -= d * d * (1 - REFRACTION) / (2 * R_EARTH);
        if (inFar(x, z, 0)) h -= 40;
        Hm[j * n + i] = h;
    }

    // vertex colours: valley farmland, forest, alpine meadow, rock on steep or high ground, snow
    const C = {
        farm: srgb(0x7d8a4e), forest: srgb(0x2f4a2c), meadow: srgb(0x6f7d4a),
        rock: srgb(0x8a8378), scree: srgb(0xa9a49a), snow: srgb(0xf2f4f7), water: srgb(0x4c6578),
    };
    const col = new THREE.Color(), tmp = new THREE.Color();
    function colour(h, slope, i, j) {
        const wobble = ((i * 73856093 ^ j * 19349663) >>> 0) % 1000 / 1000 * 120 - 60;   // breaks up contour lines
        const e = h + wobble;
        if (h < 2) return col.copy(C.water);
        col.copy(C.farm).lerp(C.forest, sstep(500, 900, e));
        col.lerp(tmp.copy(C.meadow), sstep(1750, 2050, e));
        col.lerp(tmp.copy(C.rock), Math.max(sstep(2300, 2800, e), sstep(0.55, 0.9, slope)));
        col.lerp(tmp.copy(C.snow), sstep(2850, 3150, e) * (1 - sstep(0.75, 1.1, slope)));
        return col;
    }

    // vertices (only those used), relative to the grid centre to keep float precision
    const ox = x0 + cells / 2 * sp, oz = z0 + cells / 2 * sp;
    const index = new Int32Array(n * n).fill(-1), pos = [], nor = [], rgb = [];
    const vert = (i, j) => {
        const q = j * n + i; if (index[q] >= 0) return index[q];
        const h = Hm[q];
        const dx = (Hm[j * n + Math.min(n - 1, i + 1)] - Hm[j * n + Math.max(0, i - 1)]) / (2 * sp);
        const dz = (Hm[Math.min(n - 1, j + 1) * n + i] - Hm[Math.max(0, j - 1) * n + i]) / (2 * sp);
        const l = Math.hypot(dx, 1, dz);
        pos.push(x0 + i * sp - ox, h, z0 + j * sp - oz); nor.push(-dx / l, 1 / l, -dz / l);
        const c = colour(at(Math.min(i, nx - 1), Math.min(j, nx - 1)), Math.hypot(dx, dz), i, j); rgb.push(c.r, c.g, c.b);
        return (index[q] = pos.length / 3 - 1);
    };
    const idx = [];
    const inset = Math.max(far.sp * 2, 60);
    for (let bj = 0; bj < nb; bj++) for (let bi = 0; bi < nb; bi++) {
        const s = stride[bj * nb + bi];
        const i1 = Math.min(cells, (bi + 1) * B), j1 = Math.min(cells, (bj + 1) * B);
        for (let j = bj * B; j < j1; j += s) for (let i = bi * B; i < i1; i += s) {
            const ia = Math.min(i + s, cells), ja = Math.min(j + s, cells);
            // the hole: a cell wholly inside the far grid is never seen
            if ([[i, j], [ia, j], [i, ja], [ia, ja]].every(([a, b]) => inFar(x0 + a * sp, z0 + b * sp, inset))) continue;
            const a = vert(i, j), b = vert(ia, j), c = vert(i, ja), d = vert(ia, ja);
            idx.push(a, c, b, b, c, d);
        }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(rgb, 3));
    g.setIndex(idx);
    g.computeBoundingSphere();
    const m = new THREE.MeshLambertMaterial({ vertexColors: true });
    // the shared aerial-perspective chunk, at a lighter density for the panorama
    m.onBeforeCompile = sh => {
        sh.fragmentShader = sh.fragmentShader.replace('#include <fog_fragment>',
            THREE.ShaderChunk.fog_fragment.replace('float k = fogDensity;', `float k = fogDensity * ${HAZE.toFixed(2)};`));
    };
    m.customProgramCacheKey = () => 'cathill-horizon-v1';
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(ox, 0, oz);
    mesh.renderOrder = 2;            // after the corridor and the far backdrop: depth rejects what they cover
    mesh.matrixAutoUpdate = false; mesh.updateMatrix();
    scene.add(mesh);
    return { mesh, triangles: idx.length / 3 };
}
