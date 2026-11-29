// CATHILL World: buildings. Real footprints from the route pack (Overture Maps / OSM) become
// alpine houses, chalets and resort blocks: gabled or hipped roofs on the footprint's oriented
// bounding box, flat roofs with parapets on large or irregular blocks, facades with textured
// materials and shader-drawn windows. Everything in a ~400 m chunk is merged into one mesh with
// one shared material, so the whole village costs a few draw calls. Without footprints in the
// pack, small procedural villages are laid along the route instead.

import * as THREE from 'three';
import { clamp, lerp } from './route.js';
import { ROAD_HALF, hash2, rng } from './util.js';
import { MAT, WIN, BAY, FLOOR_H, signedArea, simplifyRing, orientedBox, boxCorners, ChunkWriter, emitWalls, emitGabled, emitHipped, emitFan, emitFlat, emitBox } from './building-geometry.js';
import { createBuildingMaterial } from './building-material.js';

const CHUNK = 400;            // m, merge cell
const DRAW_DIST = 7500;       // m, chunks beyond this are not drawn (fog is nearly opaque there)
const DENSE = 24;             // buildings per 400 m cell for it to get its own chunk
const SINK = 1.5;             // m, walls continue below the lowest footprint corner

const pick = (r, list) => list[Math.min(list.length - 1, Math.floor(r * list.length))];
const PLASTER_TINTS = [[238, 234, 224], [234, 222, 194], [226, 196, 140], [236, 224, 176], [228, 196, 172], [210, 210, 204], [245, 243, 238], [222, 208, 180]];
const CONCRETE_TINTS = [[214, 212, 204], [228, 225, 216], [214, 200, 176], [196, 190, 182], [232, 230, 224], [176, 150, 120]];
const CHALET_LOWER = [[242, 240, 234], [236, 228, 210], [230, 224, 212]];
const WOOD_TINTS = [[255, 255, 255], [225, 210, 196], [255, 236, 210], [200, 186, 176]];
const ROOF_TINTS = {
    [MAT.SLATE]: [[255, 255, 255], [232, 232, 236], [210, 212, 218], [255, 250, 245]],
    [MAT.METAL]: [[110, 112, 118], [90, 92, 98], [128, 100, 86], [150, 150, 152], [104, 118, 108], [140, 78, 62]],
    [MAT.TERRA]: [[255, 240, 230], [240, 220, 210], [255, 225, 200]],
};

// Decides what a footprint becomes: type, floors, roof, materials. Deterministic per footprint.
export function planBuilding(b, ring, area, box, r) {
    const k = b.k || '', y = b.y;
    const zone = y < 900 ? 0 : y < 1600 ? 1 : 2;          // valley town · villages · ski resort
    const alpine = y > 1300;
    const rect = area / Math.max(1, 4 * box.a * box.b);
    const aspect = box.a / Math.max(0.5, box.b);
    const R = () => r();
    let kind;
    if (/church|chapel|religious|cathedral/.test(k)) kind = 'church';
    else if (/garage|shed|carport|^roof$|shelter|hut|greenhouse|parking|kiosk/.test(k) || area < 28) kind = 'shed';
    else if (/industrial|warehouse|supermarket|retail|commercial/.test(k) && area > 350) kind = 'commercial';
    else if (/barn|farm|stable|cowshed/.test(k)) kind = 'barn';
    else if (/apartments|hotel|dormitory/.test(k) && area > 140) kind = 'block';
    else if (zone === 2) kind = area > 420 ? 'block' : area > 170 ? (R() < 0.45 ? 'block' : 'chalet') : 'chalet';
    else if (zone === 1) kind = area > 650 ? (R() < 0.5 ? 'block' : 'commercial') : area > 260 && R() < 0.4 ? 'barn' : alpine ? 'chalet' : 'house';
    else kind = area > 750 ? (R() < 0.55 ? 'commercial' : 'block') : area > 260 ? (R() < 0.55 ? 'block' : 'house') : 'house';

    let floors, floorH = FLOOR_H;
    switch (kind) {
        case 'shed': floors = 1; floorH = 2.7; break;
        case 'church': floors = 1; floorH = 9 + R() * 3; break;
        case 'commercial': floors = R() < 0.6 ? 1 : 2; floorH = 4.2; break;
        case 'barn': floors = 2; floorH = 3.3; break;
        case 'block':
            if (zone === 2) floors = clamp(Math.round(4 + R() * 3 + Math.min(3, area / 600)), 4, 9);
            else floors = clamp(Math.round(3 + R() * 2 + Math.min(1.5, area / 800)), 3, 6);
            break;
        case 'chalet': floors = area < 70 ? (R() < 0.6 ? 2 : 1) : pick(R(), [2, 3, 3, 3, 4]); break;
        default: floors = area < 55 ? (R() < 0.55 ? 1 : 2) : zone === 0 ? pick(R(), [2, 2, 3, 3, 3, 4]) : pick(R(), [2, 2, 3]);
    }
    if (b.lv > 0) floors = clamp(b.lv, 1, 30);
    let wallH = floors * floorH + 0.4;

    // roof shape
    const pitchedOk = rect > 0.84 && box.b < 13;
    let roof;
    const rs = (b.rs || '').toLowerCase();
    if (rs === 'flat') roof = 'flat';
    else if (rs && pitchedOk) roof = /hip|pyramid/.test(rs) ? 'hipped' : 'gabled';
    else if (kind === 'commercial') roof = pitchedOk && box.b < 16 && R() < 0.6 ? 'gabled' : 'flat';
    else if (kind === 'block') roof = pitchedOk && R() < (zone === 2 ? 0.35 : 0.65) ? (aspect < 1.4 ? 'hipped' : 'gabled') : 'flat';
    else if (pitchedOk) roof = aspect < 1.3 ? (R() < (zone === 0 ? 0.65 : 0.45) ? 'hipped' : 'gabled') : (R() < (zone === 0 ? 0.25 : 0.1) ? 'hipped' : 'gabled');
    else if (area < 380 && ring.length <= 14) roof = 'fan';
    else roof = 'flat';
    if (floors >= 10) roof = 'flat';

    let pitch = kind === 'chalet' ? 22 + R() * 7 : kind === 'church' ? 38 + R() * 6 : kind === 'block' ? 18 + R() * 6 : kind === 'commercial' ? 12 + R() * 6 : kind === 'shed' ? 18 + R() * 12 : 27 + R() * 9;
    pitch = Math.min(pitch, THREE.MathUtils.radToDeg(Math.atan(6.5 / Math.max(1, box.b))));
    const t = Math.tan(THREE.MathUtils.degToRad(pitch));
    const overhang = kind === 'chalet' ? 0.9 + R() * 0.5 : kind === 'barn' ? 0.8 : kind === 'shed' ? 0.3 : kind === 'block' ? 0.45 : 0.45 + R() * 0.3;

    // a real height tag is the overall height: the walls stop where the roof begins
    if (b.hs && b.h >= 3 && !(b.lv > 0)) {
        const rise = roof === 'gabled' || roof === 'hipped' ? box.b * t : roof === 'fan' ? 1.2 : 0;
        wallH = Math.max(2.6, b.h - rise);
        floors = Math.max(1, Math.round((wallH - 0.4) / floorH));
    }

    // materials and facade style
    const plaster = pick(R(), PLASTER_TINTS);
    let lower = MAT.PLASTER, upper = MAT.PLASTER, switchH = 999, style = WIN.HOUSE, tint = plaster, plinth = 0.5 + R() * 0.5;
    let gableMat = null;
    if (kind === 'chalet') {
        style = WIN.CHALET;
        const allWood = R() < 0.18;
        lower = R() < 0.25 ? MAT.STONE : MAT.PLASTER; upper = MAT.WOOD;
        tint = lower === MAT.STONE ? [235, 230, 222] : pick(R(), CHALET_LOWER);
        switchH = allWood ? 0.6 : (floors >= 3 ? 2 : 1) * floorH + 0.1;
        if (floors === 1) switchH = allWood ? 0.6 : 999;
        gableMat = MAT.WOOD;
    } else if (kind === 'block') {
        if (zone === 2 && R() < 0.3) { lower = upper = MAT.FACADE; style = WIN.FACADE; tint = [235, 235, 235]; plinth = 0; }
        else { style = zone === 2 || R() < 0.5 ? WIN.BLOCK : WIN.HOUSE; tint = zone === 2 ? pick(R(), CONCRETE_TINTS) : plaster; plinth = 0.4; }
    } else if (kind === 'barn') {
        lower = MAT.STONE; upper = MAT.WOOD; switchH = 2.6 + R() * 1.5; style = WIN.NONE; tint = [235, 230, 222]; gableMat = MAT.WOOD;
    } else if (kind === 'shed') {
        style = WIN.NONE;
        if (alpine || R() < 0.4) { lower = upper = MAT.WOOD; tint = pick(R(), WOOD_TINTS); } else { tint = pick(R(), PLASTER_TINTS); }
    } else if (kind === 'church') {
        style = WIN.NONE; tint = [240, 236, 228]; plinth = 1.2;
    } else if (kind === 'commercial') {
        style = WIN.HOUSE; tint = pick(R(), CONCRETE_TINTS); plinth = 0.3;
    } else if (zone === 1 && R() < 0.3) {   // old stone farmhouse
        lower = upper = MAT.STONE; tint = [240, 236, 230];
    }
    let seed = Math.floor(R() * 256);
    if (kind === 'commercial' || kind === 'block') seed = Math.min(seed, 70);   // shutters only on houses (seed > 70)

    // roof material
    const rr = R();
    let roofMat = zone === 0 ? (rr < 0.5 ? MAT.SLATE : rr < 0.78 ? MAT.TERRA : MAT.METAL) : zone === 1 ? (rr < 0.62 ? MAT.SLATE : rr < 0.95 ? MAT.METAL : MAT.TERRA) : (rr < 0.5 ? MAT.SLATE : MAT.METAL);
    if (kind === 'commercial' || kind === 'shed' && R() < 0.5) roofMat = MAT.METAL;
    if (kind === 'church') roofMat = MAT.SLATE;
    if (kind === 'barn') roofMat = R() < 0.6 ? MAT.METAL : MAT.SLATE;
    const roofTint = pick(R(), ROOF_TINTS[roofMat]);

    return { kind, zone, floors, wallH, roof, t, overhang, lower, upper, switchH, style, tint, plinth, seed, roofMat, roofTint, gableMat, rect };
}

// Exact distance from (x, z) to the route centreline near sample i.
function routeDist(route, x, z, i) {
    const { X, Z, N } = route; let best = Infinity;
    for (let k = Math.max(0, i - 4); k < Math.min(N - 1, i + 4); k++) {
        const ax = X[k], az = Z[k], dx = X[k + 1] - ax, dz = Z[k + 1] - az, l2 = dx * dx + dz * dz || 1;
        const t = clamp(((x - ax) * dx + (z - az) * dz) / l2, 0, 1);
        best = Math.min(best, Math.hypot(x - ax - dx * t, z - az - dz * t));
    }
    return best;
}
function touchesRoad(ring, margin, route, nearestRoad) {
    const lim = ROAD_HALF + margin;
    const test = (x, z) => { const q = nearestRoad(x, z, lim + 6); return q.i >= 0 && routeDist(route, x, z, q.i) < lim; };
    let cx = 0, cz = 0;
    for (let k = 0; k < ring.length; k++) {
        const p = ring[k], q = ring[(k + 1) % ring.length], L = Math.hypot(q[0] - p[0], q[1] - p[1]), n = Math.max(1, Math.ceil(L / 2.5));
        for (let s = 0; s < n; s++) if (test(lerp(p[0], q[0], s / n), lerp(p[1], q[1], s / n))) return true;
        cx += p[0]; cz += p[1];
    }
    return test(cx / ring.length, cz / ring.length);
}

function synthFootprints({ route, groundAt, nearestRoad }) {   // fallback villages without map data
    const { X, Z, Y, TX, TZ, STEP, N, L } = route;
    const r = rng(5), houses = [], out = [];
    const villages = [{ s0: 0, s1: 700, n: 55, spread: 80 }];
    let a = -1, b = -1; for (let i = 0; i < N; i++) { if (Y[i] > 930 && a < 0) a = i; if (Y[i] > 1000) { b = i; break; } }
    if (a > 0) villages.push({ s0: a * STEP, s1: b * STEP, n: 18, spread: 50 });
    villages.push({ s0: L - 1400, s1: L, n: 70, spread: 100 });
    for (const v of villages) {
        let n = 0, tries = 0;
        while (n < v.n && tries++ < v.n * 50) {
            const s = lerp(v.s0, v.s1, r()), i = Math.round(s / STEP), sd = r() < 0.5 ? -1 : 1, off = lerp(12, v.spread, r());
            const x = X[i] - TZ[i] * off * sd, z = Z[i] + TX[i] * off * sd;
            if (nearestRoad(x, z, 10).i >= 0 || houses.some(h => Math.hypot(h[0] - x, h[1] - z) < 15)) continue;
            const big = v.n === 70 && r() < 0.45, w = big ? 14 + r() * 10 : 8 + r() * 4, d = big ? 11 + r() * 6 : 7 + r() * 3;
            const ang = route.heading(i) + (r() < 0.5 ? 0 : Math.PI / 2), ca = Math.cos(ang), sa = Math.sin(ang), p = [];
            for (const [u, vv] of [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]) p.push(x + u * ca - vv * sa, z + u * sa + vv * ca);
            let y0 = Infinity; for (let k = 0; k < 4; k++) y0 = Math.min(y0, groundAt(p[k * 2], p[k * 2 + 1]));
            houses.push([x, z]); out.push({ p, y: y0, h: 7, r: 1 }); n++;
        }
    }
    return out;
}

export function buildBuildings({ scene, renderer, route, meta, groundAt, nearestRoad }) {
    const source = meta.buildings?.length ? meta.buildings : synthFootprints({ route, groundAt, nearestRoad });
    const material = createBuildingMaterial(renderer);
    const chunks = new Map();
    const items = [];
    const stats = { footprints: source.length, built: 0, onRoad: 0, roofs: { gabled: 0, hipped: 0, fan: 0, flat: 0 } };

    for (const b of source) {
        let ring = [];
        for (let k = 0; k + 1 < b.p.length; k += 2) ring.push([b.p[k], b.p[k + 1]]);
        ring = simplifyRing(ring);
        if (ring.length < 3) continue;
        const area = Math.abs(signedArea(ring));
        if (area < 6) continue;
        const box = orientedBox(ring);
        let cx = 0, cz = 0; for (const p of ring) { cx += p[0]; cz += p[1]; } cx /= ring.length; cz /= ring.length;
        const r = rng(Math.floor(hash2(Math.round(cx * 10), Math.round(cz * 10)) * 2 ** 31));
        const P = planBuilding(b, ring, area, box, r);
        const pitched = P.roof === 'gabled' || P.roof === 'hipped';
        const foot = pitched ? boxCorners(box) : ring;     // pitched roofs sit on the rectified footprint
        if (touchesRoad(foot, 0.6 + (pitched ? P.overhang : 0), route, nearestRoad)) { stats.onRoad++; continue; }

        let gMin = b.y ?? Infinity, gMax = -Infinity;
        for (const p of foot) { const g = groundAt(p[0], p[1]); gMin = Math.min(gMin, g); gMax = Math.max(gMax, g); }
        const ground = gMin, yb = gMin - SINK - Math.min(3, (gMax - gMin) * 0.25), ye = ground + P.wallH;

        items.push({ b, ring, area, box, cx, cz, r, P, pitched, foot, ground, yb, ye });
    }

    // dense cells get their own 400 m chunk; scattered farms share a coarse 1600 m one
    const fine = new Map(), cellOf = (x, z, c) => Math.floor(x / c) + ',' + Math.floor(z / c);
    for (const it of items) { const k = cellOf(it.cx, it.cz, CHUNK); fine.set(k, (fine.get(k) || 0) + 1); }
    for (const it of items) {
        const { b, ring, area, box, cx, cz, r, P, pitched, foot, ground, yb, ye } = it;
        const dense = fine.get(cellOf(cx, cz, CHUNK)) >= DENSE, size = dense ? CHUNK : CHUNK * 4;
        const key = (dense ? 'f' : 'c') + cellOf(cx, cz, size);
        let w = chunks.get(key);
        if (!w) { w = new ChunkWriter((Math.floor(cx / size) + 0.5) * size, (Math.floor(cz / size) + 0.5) * size); chunks.set(key, w); }
        w.y += ground; w.count++;

        const wall = { mat: P.lower, upper: P.upper, style: P.style, seed: P.seed, switchH: P.switchH, winTop: P.wallH - 0.35, plinth: P.plinth, tint: P.tint };
        const gable = { ...wall, mat: P.gableMat ?? P.upper, upper: P.gableMat ?? P.upper, style: 0, switchH: 999, plinth: 0, tint: P.gableMat === MAT.WOOD ? [255, 255, 255] : P.tint };
        if (gable.mat === MAT.WOOD && P.lower !== MAT.WOOD && P.upper === MAT.WOOD) gable.tint = [255, 255, 255];
        const roof = { mat: P.roofMat, upper: P.roofMat, style: 0, seed: P.seed, switchH: 999, winTop: 0, plinth: 0, tint: P.roofTint };
        const soffit = { ...roof, mat: P.zone >= 1 || P.kind === 'chalet' ? MAT.WOOD : MAT.PLASTER, upper: MAT.WOOD, tint: P.zone >= 1 ? [200, 180, 160] : [235, 232, 225] };
        soffit.upper = soffit.mat;
        const parapet = P.roof === 'flat' ? (P.kind === 'commercial' ? 0.5 : 0.7) : 0;
        emitWalls(w, foot, yb, ye + parapet, ground, wall);
        stats.roofs[P.roof]++;
        if (P.roof === 'gabled') emitGabled(w, box, ye, P.t, P.overhang, P.overhang * 0.7, ground, roof, gable, soffit);
        else if (P.roof === 'hipped') emitHipped(w, box, ye, P.t, P.overhang, ground, roof, soffit);
        else if (P.roof === 'fan') emitFan(w, foot, ye, Math.min(3, Math.sqrt(area) * 0.25), ground, roof);
        else {
            const flatRoof = { ...roof, mat: MAT.FLAT, upper: MAT.FLAT, tint: P.kind === 'commercial' ? [150, 150, 150] : [120, 118, 114] };
            emitFlat(w, foot, ye, parapet, ground, flatRoof, wall);
            if (P.floors >= 4 && area > 150) {   // lift / stair room on top of blocks
                const fb = { ...wall, mat: wall.mat === MAT.FACADE ? MAT.PLASTER : wall.mat, upper: MAT.PLASTER, tint: wall.mat === MAT.FACADE ? [200, 200, 200] : wall.tint, plinth: 0, switchH: 999 };
                emitBox(w, box.cx, box.cz, box.ux, box.uz, Math.min(3, box.a * 0.3), Math.min(2.2, box.b * 0.35), ye, 2.6, ground, fb, flatRoof);
            }
        }
        if (pitched && P.kind !== 'block' && P.kind !== 'shed' && P.kind !== 'church' && r() < 0.7) {   // chimney near the ridge
            const off = (r() - 0.5) * box.a * 1.2, side = (r() - 0.5) * box.b * 0.6;
            const ccx = box.cx + box.ux * off - box.uz * side, ccz = box.cz + box.uz * off + box.ux * side;
            const ridge = ye + box.b * P.t - Math.abs(side) * P.t;
            const ch = { ...wall, mat: P.zone === 0 ? MAT.PLASTER : MAT.STONE, upper: P.zone === 0 ? MAT.PLASTER : MAT.STONE, plinth: 0, switchH: 999 };
            emitBox(w, ccx, ccz, box.ux, box.uz, 0.35, 0.35, ridge - 1.2, 2.0, ground, ch, { ...roof, mat: MAT.METAL, upper: MAT.METAL, tint: [70, 70, 72] });
        }
        stats.built++;
    }

    const meshes = [], lods = [];
    for (const w of chunks.values()) {
        const geo = w.geometry();
        const mesh = new THREE.Mesh(geo, material);
        mesh.castShadow = true; mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        const lod = new THREE.LOD();
        const cy = w.y / w.count;
        lod.position.set(w.ox, cy, w.oz);
        mesh.position.set(0, -cy, 0); mesh.updateMatrix();
        lod.addLevel(mesh, 0);
        lod.addLevel(new THREE.Object3D(), DRAW_DIST); lods.push(lod);
        lod.updateMatrix(); lod.matrixAutoUpdate = false;
        scene.add(lod); meshes.push(mesh);
    }
    stats.chunks = meshes.length;
    stats.triangles = meshes.reduce((s, m) => s + m.geometry.index.count / 3, 0);
    console.info('[world] buildings', JSON.stringify(stats));
    // quality hook: draw distance, and the distance beyond which the shader skips window detail
    function setQuality(q) {
        for (const l of lods) l.levels[1].distance = q.buildings.drawDist;
        material.userData.uniforms.uBWinDist.value = q.buildings.windowDist;
        // Low: the Lambert twin of the facade material (see building-material.js)
        const use = q.label === 'Low' && material.userData.lowMaterial ? material.userData.lowMaterial : material;
        for (const m of meshes) if (m.material !== use) m.material = use;
    }
    return { meshes, material, stats, setQuality };
}
