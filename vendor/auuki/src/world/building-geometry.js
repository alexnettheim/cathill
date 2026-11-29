// CATHILL World: building geometry. Pure footprint maths (cleanup, oriented bounding box) and a
// writer that emits walls and roofs into one interleaved buffer per spatial chunk.
//
// Every face carries the same vertex layout, so walls and roofs of all materials share one draw
// call per chunk (see building-material.js for the shader that decodes it):
//   position   f32×3   chunk-relative metres
//   normal     i8×3    flat face normal
//   uv         f32×2   metres: walls (along the wall from the first window bay, height above
//                      ground); roofs (along the eave, down the slope)
//   aBMat      u8×4    lower material, upper material, window style, per-building seed
//   aBGeo      f32×4   upper-material switch height, top of windows, window run length, plinth
//   aBTint     u8×3    sRGB tint

import * as THREE from 'three';

// Material ids, matching the texture-array layers in building-material.js (FLAT reuses plaster).
export const MAT = { PLASTER: 0, WOOD: 1, STONE: 2, FACADE: 3, SLATE: 4, METAL: 5, TERRA: 6, FLAT: 7 };
// Window styles: 0 none, 1 town house (shutters by seed), 2 chalet (wood frames, shutters,
// balconies on the wood floors), 3 apartment block (french windows, balcony bands), 4 textured
// facade (the texture has its own windows).
export const WIN = { NONE: 0, HOUSE: 1, CHALET: 2, BLOCK: 3, FACADE: 4 };
export const BAY = [3.0, 3.0, 2.8, 2.7, 3.0];
export const FLOOR_H = 2.9;

// ───────────────────────── footprint maths ─────────────────────────
export function signedArea(P) {
    let a = 0;
    for (let k = 0; k < P.length; k++) { const p = P[k], q = P[(k + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; }
    return a / 2;
}

// Drops duplicate and nearly collinear points (deviation < tol metres) from a closed ring.
export function simplifyRing(P, tol = 0.35) {
    let R = P.filter((p, k) => { const q = P[(k + 1) % P.length]; return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.25; });
    let changed = true;
    while (changed && R.length > 3) {
        changed = false;
        let best = -1, bestD = tol;
        for (let k = 0; k < R.length; k++) {
            const a = R[(k + R.length - 1) % R.length], p = R[k], b = R[(k + 1) % R.length];
            const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1e-9;
            const d = Math.abs((p[0] - a[0]) * dz - (p[1] - a[1]) * dx) / l;
            if (d < bestD) { bestD = d; best = k; }
        }
        if (best >= 0) { R.splice(best, 1); changed = true; }
    }
    return R;
}

// Minimum-area oriented bounding rectangle, tested over every edge direction.
// Returns the centre, the long axis (ux, uz), the half extents a ≥ b and the box area.
export function orientedBox(P) {
    let best = null;
    for (let k = 0; k < P.length; k++) {
        const p = P[k], q = P[(k + 1) % P.length], l = Math.hypot(q[0] - p[0], q[1] - p[1]);
        if (l < 1e-6) continue;
        const ux = (q[0] - p[0]) / l, uz = (q[1] - p[1]) / l;
        let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
        for (const r of P) { const u = r[0] * ux + r[1] * uz, v = -r[0] * uz + r[1] * ux; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
        const area = (u1 - u0) * (v1 - v0);
        if (!best || area < best.area) best = { ux, uz, u0, u1, v0, v1, area };
    }
    let { ux, uz, u0, u1, v0, v1, area } = best;
    const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
    const cx = uc * ux - vc * uz, cz = uc * uz + vc * ux;
    let a = (u1 - u0) / 2, b = (v1 - v0) / 2;
    if (b > a) { [a, b] = [b, a]; [ux, uz] = [-uz, ux]; }
    return { cx, cz, ux, uz, a, b, area };
}

export function boxCorners(o, grow = 0) {   // counter-clockwise in the signed-area sense
    const { cx, cz, ux, uz } = o, a = o.a + grow, b = o.b + grow, vx = -uz, vz = ux;
    return [[-a, -b], [a, -b], [a, b], [-a, b]].map(([u, v]) => [cx + u * ux + v * vx, cz + u * uz + v * vz]);
}

// ───────────────────────── chunk writer ─────────────────────────
export class ChunkWriter {
    constructor(ox, oz) {
        this.ox = ox; this.oz = oz;
        this.pos = []; this.nrm = []; this.uv = []; this.mat = []; this.geo = []; this.tint = []; this.idx = [];
        this.n = 0; this.y = 0; this.count = 0;
    }
    // Emits a convex planar polygon (3+ points [x, y, z] in world space) as a triangle fan, with
    // the winding fixed so the face points along `n`. uvs: one [u, v] per point.
    face(pts, uvs, n, s) {
        const base = this.n;
        for (let k = 0; k < pts.length; k++) {
            const p = pts[k];
            this.pos.push(p[0] - this.ox, p[1], p[2] - this.oz);
            this.nrm.push(Math.round(n[0] * 127), Math.round(n[1] * 127), Math.round(n[2] * 127));
            this.uv.push(uvs[k][0], uvs[k][1]);
            this.mat.push(s.mat, s.upper, s.style, s.seed);
            this.geo.push(s.switchH, s.winTop, s.uMax || 0, s.plinth);
            this.tint.push(s.tint[0], s.tint[1], s.tint[2]);
        }
        const a = pts[0], b = pts[1], c = pts[2];
        const cr = [(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]), (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]), (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])];
        const flip = cr[0] * n[0] + cr[1] * n[1] + cr[2] * n[2] < 0;
        for (let k = 1; k + 1 < pts.length; k++) {
            if (flip) this.idx.push(base, base + k + 1, base + k); else this.idx.push(base, base + k, base + k + 1);
        }
        this.n += pts.length;
    }
    // Triangles from an index list over shared points (used for flat roofs of concave footprints).
    tris(pts, uvs, faces, n, s) {
        const base = this.n;
        for (let k = 0; k < pts.length; k++) {
            const p = pts[k];
            this.pos.push(p[0] - this.ox, p[1], p[2] - this.oz);
            this.nrm.push(Math.round(n[0] * 127), Math.round(n[1] * 127), Math.round(n[2] * 127));
            this.uv.push(uvs[k][0], uvs[k][1]);
            this.mat.push(s.mat, s.upper, s.style, s.seed);
            this.geo.push(s.switchH, s.winTop, 0, s.plinth);
            this.tint.push(s.tint[0], s.tint[1], s.tint[2]);
        }
        for (const [a, b, c] of faces) {
            const A = pts[a], B = pts[b], C = pts[c];
            const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
            if (ny * n[1] < 0) this.idx.push(base + a, base + c, base + b); else this.idx.push(base + a, base + b, base + c);
        }
        this.n += pts.length;
    }
    geometry() {
        const g = new THREE.BufferGeometry();
        const free = function () { this.array = null; };   // GPU keeps the data; drop the JS copy
        const attr = (arr, size, norm = false) => new THREE.BufferAttribute(arr, size, norm).onUpload(free);
        g.setAttribute('position', attr(new Float32Array(this.pos), 3));
        g.setAttribute('normal', attr(new Int8Array(this.nrm), 3, true));
        g.setAttribute('uv', attr(new Float32Array(this.uv), 2));
        g.setAttribute('aBMat', attr(new Uint8Array(this.mat), 4));
        g.setAttribute('aBGeo', attr(new Float32Array(this.geo), 4));
        g.setAttribute('aBTint', attr(new Uint8Array(this.tint), 3, true));
        g.setIndex(new THREE.BufferAttribute(this.n > 65535 ? new Uint32Array(this.idx) : new Uint16Array(this.idx), 1).onUpload(free));
        g.computeBoundingSphere();
        g.computeBoundingBox();
        return g;
    }
}

// ───────────────────────── building parts ─────────────────────────
const UP = [0, 1, 0], DOWN = [0, -1, 0];

// Walls along a closed ring from yb to yt (world y); the outward side is known from the ring's
// winding. Window bays are centred on each wall so they never straddle a corner.
export function emitWalls(w, ring, yb, yt, ground, s, { inner = false, bay = BAY[s.style] } = {}) {
    const ccw = signedArea(ring) > 0;
    for (let k = 0; k < ring.length; k++) {
        const p = ring[k], q = ring[(k + 1) % ring.length];
        const dx = q[0] - p[0], dz = q[1] - p[1], L = Math.hypot(dx, dz);
        if (L < 0.05) continue;
        let nx = ccw ? dz / L : -dz / L, nz = ccw ? -dx / L : dx / L;
        if (inner) { nx = -nx; nz = -nz; }
        const nb = s.style && s.style !== 4 ? Math.max(0, Math.floor((L - 0.9) / bay)) : 0;
        const uMax = nb * bay, off = s.style === 4 ? 0 : (L - uMax) / 2;
        const v0 = yb - ground, v1 = yt - ground;
        w.face([[p[0], yb, p[1]], [q[0], yb, q[1]], [q[0], yt, q[1]], [p[0], yt, p[1]]],
            [[-off, v0], [L - off, v0], [L - off, v1], [-off, v1]], [nx, 0, nz], { ...s, uMax });
    }
}

// Gabled roof over an oriented box: two slopes, gable triangles, plus (detail) undersides and
// fascia boards. o = box, ye = eave (wall top) y, t = tan(pitch).
export function emitGabled(w, o, ye, t, oe, og, ground, roof, gable, soffit) {
    const { ux, uz, a, b } = o, vx = -uz, vz = ux;
    const P = (u, v, y) => [o.cx + u * ux + v * vx, y, o.cz + u * uz + v * vz];
    const yr = ye + b * t, yEave = ye - oe * t, cosp = 1 / Math.sqrt(1 + t * t), sinp = t * cosp;
    const A = a + og, slope = (b + oe) / cosp, TH = 0.22;
    for (const sd of [1, -1]) {
        const n = [vx * sd * sinp, cosp, vz * sd * sinp];
        w.face([P(-A, sd * (b + oe), yEave), P(A, sd * (b + oe), yEave), P(A, 0, yr), P(-A, 0, yr)],
            [[0, -slope], [2 * A, -slope], [2 * A, 0], [0, 0]], n, roof);
        // underside and fascia
        w.face([P(-A, sd * (b + oe), yEave - TH), P(A, sd * (b + oe), yEave - TH), P(A, 0, yr - TH), P(-A, 0, yr - TH)],
            [[0, slope], [2 * A, slope], [2 * A, 0], [0, 0]], [-n[0], -n[1], -n[2]], soffit);
        w.face([P(-A, sd * (b + oe), yEave), P(A, sd * (b + oe), yEave), P(A, sd * (b + oe), yEave - TH), P(-A, sd * (b + oe), yEave - TH)],
            [[0, 0], [2 * A, 0], [2 * A, -TH], [0, -TH]], [vx * sd, 0, vz * sd], soffit);
        for (const su of [1, -1]) {   // rake boards on the gable ends
            w.face([P(su * A, sd * (b + oe), yEave), P(su * A, 0, yr), P(su * A, 0, yr - TH), P(su * A, sd * (b + oe), yEave - TH)],
                [[0, 0], [slope, 0], [slope, -TH], [0, -TH]], [ux * su, 0, uz * su], soffit);
        }
    }
    for (const su of [1, -1]) {   // gable triangles in the wall plane
        w.face([P(su * a, -b, ye), P(su * a, b, ye), P(su * a, 0, yr)],
            [[0, ye - ground], [2 * b, ye - ground], [b, yr - ground]], [ux * su, 0, uz * su], gable);
    }
    return yr;
}

// Hipped roof over an oriented box (a pyramid when the box is square).
export function emitHipped(w, o, ye, t, oe, ground, roof, soffit) {
    const { ux, uz, a, b } = o, vx = -uz, vz = ux;
    const P = (u, v, y) => [o.cx + u * ux + v * vx, y, o.cz + u * uz + v * vz];
    const yr = ye + b * t, yEave = ye - oe * t, cosp = 1 / Math.sqrt(1 + t * t), sinp = t * cosp;
    const A = a + oe, B = b + oe, r = a - b, slope = B / cosp, TH = 0.2;
    for (const sd of [1, -1]) {   // long sides (trapezoids)
        w.face([P(-A, sd * B, yEave), P(A, sd * B, yEave), P(r, 0, yr), P(-r, 0, yr)],
            [[0, -slope], [2 * A, -slope], [A + r, 0], [A - r, 0]], [vx * sd * sinp, cosp, vz * sd * sinp], roof);
        w.face([P(-A, sd * B, yEave), P(A, sd * B, yEave), P(A, sd * B, yEave - TH), P(-A, sd * B, yEave - TH)],
            [[0, 0], [2 * A, 0], [2 * A, -TH], [0, -TH]], [vx * sd, 0, vz * sd], soffit);
    }
    for (const su of [1, -1]) {   // hip ends (triangles)
        w.face([P(su * A, -B, yEave), P(su * A, B, yEave), P(su * r, 0, yr)],
            [[0, -slope], [2 * B, -slope], [B, 0]], [ux * su * sinp, cosp, uz * su * sinp], roof);
        w.face([P(su * A, -B, yEave), P(su * A, B, yEave), P(su * A, B, yEave - TH), P(su * A, -B, yEave - TH)],
            [[0, 0], [2 * B, 0], [2 * B, -TH], [0, -TH]], [ux * su, 0, uz * su], soffit);
    }
    // flat soffit under the eaves
    w.face([P(-A, -B, yEave - TH), P(A, -B, yEave - TH), P(A, B, yEave - TH), P(-A, B, yEave - TH)],
        [[0, 0], [2 * A, 0], [2 * A, 2 * B], [0, 2 * B]], DOWN, soffit);
    return yr;
}

// Low pyramid fanned to the centroid: a cheap pitched roof for small irregular footprints.
export function emitFan(w, ring, ye, rise, ground, roof) {
    let cx = 0, cz = 0; for (const p of ring) { cx += p[0]; cz += p[1]; } cx /= ring.length; cz /= ring.length;
    for (let k = 0; k < ring.length; k++) {
        const p = ring[k], q = ring[(k + 1) % ring.length];
        const e = [q[0] - p[0], 0, q[1] - p[1]], d = [cx - p[0], rise, cz - p[1]];
        let n = [e[1] * d[2] - e[2] * d[1], e[2] * d[0] - e[0] * d[2], e[0] * d[1] - e[1] * d[0]];
        if (n[1] < 0) n = n.map(v => -v);
        const l = Math.hypot(...n) || 1; n = n.map(v => v / l);
        const L = Math.hypot(e[0], e[2]), mx = (p[0] + q[0]) / 2, mz = (p[1] + q[1]) / 2;
        const sl = Math.hypot(Math.hypot(cx - mx, cz - mz), rise);
        w.face([[p[0], ye, p[1]], [q[0], ye, q[1]], [cx, ye + rise, cz]], [[0, -sl], [L, -sl], [L / 2, 0]], n, roof);
    }
}

// Flat roof with a parapet: the cap is triangulated (concave footprints are fine).
export function emitFlat(w, ring, yTop, parapet, ground, roof, wallSpec) {
    const contour = ring.map(p => new THREE.Vector2(p[0], p[1]));
    const faces = THREE.ShapeUtils.triangulateShape(contour, []);
    w.tris(ring.map(p => [p[0], yTop, p[1]]), ring.map(p => [p[0] / 5, p[1] / 5]), faces, UP, roof);
    if (parapet > 0) emitWalls(w, ring, yTop, yTop + parapet, ground, { ...wallSpec, style: 0 }, { inner: true });
}

// Simple box (lift room, chimney) standing on y0.
export function emitBox(w, cx, cz, ux, uz, a, b, y0, h, ground, s, top) {
    const o = { cx, cz, ux, uz, a, b };
    const ring = boxCorners(o);
    emitWalls(w, ring, y0, y0 + h, ground, { ...s, style: 0 });
    w.face(ring.map(p => [p[0], y0 + h, p[1]]), ring.map(p => [p[0] - cx, p[1] - cz]), UP, top || s);
}
