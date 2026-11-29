// CATHILL World: side roads, paths and rivers from OpenStreetMap, draped on the terrain as ribbons.

import * as THREE from 'three';
import { srgb } from './util.js';

export function buildRibbons({ scene, meta, near, groundAt }) {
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
        // polygon offset keeps the ribbon above the terrain it was sampled from, without z-fighting
        const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3, side: THREE.DoubleSide }));
        m.receiveShadow = true; scene.add(m);
    };
    const inCorr = r => r.p.length >= 4 && near.contains(r.p[0], r.p[1]);
    ribbons((meta.roads || []).filter(r => inCorr(r) && !r.t && !['path', 'footway', 'steps', 'bridleway'].includes(r.k)), srgb(0x4a4b4d), 0.25, 9);
    ribbons((meta.roads || []).filter(r => inCorr(r) && ['path', 'footway', 'track', 'bridleway'].includes(r.k)), srgb(0x9b8f74), 0.2, 3);
    ribbons((meta.rivers || []), srgb(0x4f7f99), 0.35, 20);
}
