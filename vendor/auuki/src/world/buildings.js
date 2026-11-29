// CATHILL World: buildings. OpenStreetMap footprints when the pack has them, otherwise simple
// procedural villages along the route. All walls and all roofs are merged into two meshes.

import * as THREE from 'three';
import { lerp } from './route.js';
import { rng, srgb } from './util.js';

export function buildBuildings({ scene, route, meta, groundAt, nearestRoad }) {
    const { X, Z, Y, TX, TZ, STEP, N, L } = route;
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
    return { walls: build(walls, THREE.DoubleSide), roofs: build(roofs, THREE.DoubleSide) };
}
