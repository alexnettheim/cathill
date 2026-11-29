// CATHILL World: forests. Instanced 3D trees close by, crossed billboards further out,
// bucketed into 512 m chunks so each chunk is culled and LOD-switched on its own.

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { rng, hash2, vnoise, srgb, V3, canvasTexture } from './util.js';

export function conifer(radius, height, color) {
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
export function broadleaf(radius, height) {
    const trunk = new THREE.CylinderGeometry(0.1 * radius, 0.14 * radius, 0.5 * height, 5); trunk.translate(0, 0.25 * height, 0);
    const crown = new THREE.IcosahedronGeometry(radius, 1); crown.scale(1, 0.85, 1); crown.translate(0, height * 0.62, 0);
    return mergeGeometries([paint(trunk, 0x5a4532), paint(crown, 0x5f7f38)]);
}
// Bakes a flat vertex colour so all tree parts share one vertex-coloured material.
function paint(g, hex) {
    g = g.index ? g.toNonIndexed() : g;
    const c = srgb(hex), n = g.attributes.position.count, col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.deleteAttribute('uv');
    return g;
}
export function billboardGeometry() {   // two crossed quads, normals up so lighting is even all round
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
export function treeSpriteTexture() {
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

export function buildForests({ scene, pack, near, far, groundAt, nearestRoad }) {
    const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), sc = new THREE.Vector3(), ps = new THREE.Vector3(), up = V3(0, 1, 0), cc = new THREE.Color();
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
    return { total, chunks: buckets.size };
}
