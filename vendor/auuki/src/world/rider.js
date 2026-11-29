// CATHILL World: the rider and the bike.
//
// The rider is a MakeHuman (CC0) body, built offline by scripts/build-rider-mesh.js into
// assets/models/rider-human.glb: a lean athletic man, ~10k triangles, 25 bones. The kit is drawn
// by the body's shader from bind-space coordinates (no UVs or textures): a CATHILL orange jersey
// with darker side panels, sleeve cuffs and a white chest/back band with the wordmark, black bib
// shorts with leg grippers, socks, shoes and gloves. Lycra gets sheen and a fine knit bump, skin a
// soft warm wrap term. A helmet with vents and mirrored glasses ride on the head bone.
//
// The bike is a procedural drop-bar road bike (1.0 m wheelbase, 700c deep carbon wheels, cranks,
// chain and cassette), merged into a few meshes that share one physical material; roughness,
// metalness and clear coat come per vertex, so the frame is glossy clear coat, the rims carbon,
// the hubs metal and the tyres rubber in a single draw call each. A soft contact shadow sits under it.
//
// Motion is procedural, from Auuki's cadence, power and grade: two-bone IK for legs (to the pedals,
// with ankling and the knee tracking slightly in) and arms (to the hoods, the tops on seated
// climbs); hip rock and an upper-body bob that grow with power; out of the saddle on steep grades
// at high power, with the bike rocking under the rider; the head looks up the road with occasional
// small glances.
//
// Interface used by world.js: { group, wheels, body, poseLegs(crank), update(dt, state), setShadow(on), setQuality(q) },
// where q is quality.js's `rider` entry ({ physical, sheen, detail, segs }); createRider(q) takes the same.
// Cost: ~18.6k triangles on High/Medium (body 10k, bike + wheels + cranks, helmet + glasses + shoes), ~15.6k on
// Low; 7 draw calls: body, helmet/shoes (one skinned mesh), bike, 2 wheels, cranks, contact shadow
// (+6 in the shadow pass). Low: standard material, no sheen, knit bump or clear coat.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clamp } from './route.js';
import { srgb, V3 } from './util.js';

const RIDER_URL = new URL('./assets/models/rider-human.glb', import.meta.url);

// ── bike geometry (bike space: +Z forward, +Y up, rider's right side is −X) ──
const WHEEL_R = 0.34, CRANK = 0.1725;
const BB = V3(0, 0.27, 0), RH = V3(0, WHEEL_R, -0.405), FH = V3(0, WHEEL_R, 0.595);
const SEAT_DIR = V3(0, Math.sin(THREE.MathUtils.degToRad(73.5)), -Math.cos(THREE.MathUtils.degToRad(73.5)));
const ST_TOP = BB.clone().addScaledVector(SEAT_DIR, 0.53);
const HT_TOP = V3(0, 0.835, 0.39), HT_BOT = V3(0, 0.68, 0.437);
const STEER_TOP = V3(0, 0.868, 0.381), BAR = V3(0, 0.856, 0.492);
const HOOD = V3(0.205, 0.872, 0.585);          // left hood (mirror x for the right)

// kit and skin colours (sRGB hex); the kit ones are shader uniforms, so a setting could change them
export const KIT = { jersey: 0xff6a2b, panel: 0x1d2229, band: 0xf4f5f6, bib: 0x111317, gripper: 0xff6a2b, sock: 0xf0f1f3, shoe: 0x17191c, glove: 0x16181b, skin: 0xc68c69, hair: 0x2a1d15 };

// [colour, roughness, metalness, clear coat] for the shared bike/helmet material
const M = {
    frame: [0x1e232b, 0.32, 0.25, 1], accent: [0xff6a2b, 0.35, 0.1, 1], tyre: [0x1a1a1a, 0.88, 0, 0], tread: [0x222222, 0.95, 0, 0],
    rim: [0x15161a, 0.38, 0.05, 1], rimLogo: [0xd9dcdf, 0.4, 0.05, 1], hub: [0x9ea4aa, 0.28, 1, 0], spoke: [0x111214, 0.4, 0.4, 0],
    alloy: [0xb4b9bf, 0.25, 1, 0], darkAlloy: [0x2b2e33, 0.35, 0.9, 0], chain: [0x6d7177, 0.42, 0.9, 0], black: [0x0d0e10, 0.55, 0.1, 0],
    gloss: [0x0d0e10, 0.3, 0.1, 1], saddle: [0x111214, 0.62, 0, 0.2], tape: [0x131416, 0.85, 0, 0], bottle: [0xe9ecef, 0.42, 0, 0.3],
    helmet: [0xf3f4f6, 0.3, 0, 1], vent: [0x16181b, 0.75, 0, 0], lens: [0x6a7fae, 0.06, 1, 1], glassFrame: [0x15171a, 0.35, 0, 0.6], strap: [0x202328, 0.8, 0, 0],
    shoe: [0x17191c, 0.35, 0, 0.7], shoeStrap: [0xeceef0, 0.4, 0, 0.7], sole: [0x2a2c30, 0.6, 0, 0],
};

// Bakes colour + (roughness, metalness, clear coat) into a geometry (non-indexed: position, normal, color, pbr).
function paint(g, m) {
    g = g.index ? g.toNonIndexed() : g;
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
    const c = srgb(m[0]), n = g.attributes.position.count, col = new Float32Array(n * 3), pbr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { col.set([c.r, c.g, c.b], i * 3); pbr.set([m[1], m[2], m[3]], i * 3); }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.setAttribute('pbr', new THREE.BufferAttribute(pbr, 3));
    return g;
}
const UP = V3(0, 1, 0);
function tubeGeo(a, b, r0, r1 = r0, seg = 8) {
    const d = b.clone().sub(a), g = new THREE.CylinderGeometry(r1, r0, d.length(), seg, 1, false);
    const q = new THREE.Quaternion().setFromUnitVectors(UP, d.clone().normalize());
    g.applyQuaternion(q); g.translate(a.x + d.x / 2, a.y + d.y / 2, a.z + d.z / 2);
    return g;
}
function boxAt(w, h, d, pos, rotX = 0) { const g = new THREE.BoxGeometry(w, h, d); g.rotateX(rotX); g.translate(pos.x, pos.y, pos.z); return g; }
// tube with an elliptical (aero) section: wider along the bike than across it
function aeroTube(a, b, rAcross, rAlong, seg = 10) {
    const g = tubeGeo(V3(0, 0, 0), V3(0, a.distanceTo(b), 0), 1, 1, seg), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) * rAcross, p.getY(i), p.getZ(i) * rAlong);
    g.computeVertexNormals();
    const d = b.clone().sub(a).normalize(), q = new THREE.Quaternion().setFromUnitVectors(UP, d);
    g.applyQuaternion(q); g.translate(a.x, a.y, a.z);
    return g;
}

function buildBike(saddleTop, segs) {
    const parts = [];
    const add = (g, m) => parts.push(paint(g, m));
    // main triangle and rear end: aero-section tubes read as a modern carbon frame
    add(aeroTube(BB, HT_BOT, 0.022, 0.032, segs), M.frame);                 // down tube
    add(aeroTube(ST_TOP, HT_TOP, 0.016, 0.021, segs), M.frame);             // top tube
    add(aeroTube(BB, ST_TOP, 0.018, 0.026, segs), M.frame);                 // seat tube
    add(tubeGeo(HT_BOT, HT_TOP, 0.025, 0.021, segs), M.frame);              // head tube
    add(tubeGeo(HT_BOT.clone().lerp(HT_TOP, 0.2), HT_BOT.clone().lerp(HT_TOP, 0.8), 0.0258, 0.0218, segs), M.accent);   // head-tube band
    add(aeroTube(BB.clone().lerp(HT_BOT, 0.42), BB.clone().lerp(HT_BOT, 0.72), 0.0225, 0.0325, segs), M.accent);          // down-tube logo panel
    add(tubeGeo(V3(-0.045, BB.y, BB.z), V3(0.045, BB.y, BB.z), 0.03, 0.03, segs), M.frame);                              // BB shell
    for (const sx of [-1, 1]) {
        const hub = RH.clone().setX(0.062 * sx), bb = BB.clone().setX(0.035 * sx).setZ(-0.03), st = ST_TOP.clone().setX(0.018 * sx).add(V3(0, -0.06, -0.01));
        add(tubeGeo(bb, hub, 0.014, 0.009, 6), M.frame);                     // chainstays
        add(tubeGeo(st, hub, 0.010, 0.0075, 6), M.frame);                    // dropped seatstays
        const fh = FH.clone().setX(0.05 * sx), crown = HT_BOT.clone().setX(0.03 * sx).add(V3(0, -0.02, 0.006));
        const mid = crown.clone().lerp(fh, 0.5).add(V3(0, 0, 0.014));
        add(aeroTube(crown, mid, 0.012, 0.019, 6), M.frame); add(aeroTube(mid, fh, 0.01, 0.014, 6), M.frame);   // fork blades
    }
    add(tubeGeo(HT_BOT.clone().add(V3(0, -0.035, 0.008)), HT_BOT.clone().add(V3(0, 0.005, -0.002)), 0.034, 0.03, segs), M.frame);   // fork crown
    add(tubeGeo(HT_TOP, STEER_TOP, 0.018), M.gloss);                         // spacers
    add(aeroTube(STEER_TOP.clone().add(V3(0, 0, -0.012)), BAR.clone().add(V3(0, 0, 0.004)), 0.017, 0.02, segs), M.gloss);   // stem
    // drop handlebar: one tube from the left drop end, across the tops, to the right drop end
    const half = [V3(0.21, 0.728, 0.468), V3(0.214, 0.722, 0.53), V3(0.214, 0.755, 0.585), V3(0.21, 0.818, 0.598), V3(0.205, 0.856, 0.565), V3(0.19, 0.858, 0.505), V3(0.13, 0.857, 0.493), V3(0.0, 0.856, 0.492)];
    const barPts = [...half, ...half.slice(0, -1).reverse().map(p => p.clone().setX(-p.x))];
    add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(barPts), 56, 0.0125, segs > 6 ? 7 : 5, false), M.tape);
    for (const sx of [-1, 1]) {   // brake hoods and lever blades
        add(boxAt(0.032, 0.042, 0.075, V3(HOOD.x * sx, HOOD.y - 0.006, HOOD.z), -0.35), M.black);
        add(tubeGeo(V3(HOOD.x * sx, HOOD.y - 0.01, HOOD.z + 0.035), V3(0.212 * sx, 0.765, 0.62), 0.007, 0.005, 5), M.gloss);
    }
    // seatpost and saddle
    const clamp0 = saddleTop.clone().add(V3(0, -0.035, -0.02));
    add(aeroTube(ST_TOP.clone().addScaledVector(SEAT_DIR, -0.04), clamp0, 0.0125, 0.018, segs), M.gloss);
    const sh = new THREE.Shape();   // saddle outline seen from above (x across, y = along the bike)
    sh.moveTo(0, 0.155); sh.bezierCurveTo(0.03, 0.15, 0.025, 0.06, 0.035, 0.0); sh.bezierCurveTo(0.05, -0.06, 0.075, -0.09, 0.07, -0.115);
    sh.bezierCurveTo(0.06, -0.135, -0.06, -0.135, -0.07, -0.115); sh.bezierCurveTo(-0.075, -0.09, -0.05, -0.06, -0.035, 0.0); sh.bezierCurveTo(-0.025, 0.06, -0.03, 0.15, 0, 0.155);
    const sg = new THREE.ExtrudeGeometry(sh, { depth: 0.022, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.008, bevelSegments: 2, curveSegments: 5 });
    sg.rotateX(-Math.PI / 2); sg.translate(saddleTop.x, saddleTop.y - 0.032, saddleTop.z + 0.02);
    add(sg, M.saddle);
    // bottle and cage on the down tube
    const dtA = BB.clone().lerp(HT_BOT, 0.24), dtB = BB.clone().lerp(HT_BOT, 0.62), nrm = V3(0, 0.95, 0.3).normalize();
    add(tubeGeo(dtA.clone().addScaledVector(nrm, 0.058), dtB.clone().addScaledVector(nrm, 0.058), 0.034, 0.034, segs + 2), M.bottle);
    add(tubeGeo(dtB.clone().addScaledVector(nrm, 0.058), dtB.clone().addScaledVector(nrm, 0.058).add(V3(0, 0.012, 0.006)), 0.02, 0.012, 8), M.black);
    // drivetrain (right side, −X): cassette of stacked sprockets, rear derailleur, chain runs
    for (let k = 0; k < 7; k++) add(tubeGeo(RH.clone().setX(-0.026 - k * 0.0045), RH.clone().setX(-0.0285 - k * 0.0045), 0.054 - k * 0.0045, 0.054 - k * 0.0045, 20), k % 2 ? M.darkAlloy : M.alloy);
    add(boxAt(0.012, 0.075, 0.03, RH.clone().add(V3(-0.055, -0.07, 0.01)), 0.25), M.darkAlloy);   // derailleur cage
    add(tubeGeo(RH.clone().add(V3(-0.05, -0.005, 0.0)), RH.clone().add(V3(-0.055, -0.045, 0.012)), 0.008, 0.008, 5), M.darkAlloy);
    for (const [y0, y1, z1] of [[0.105, 0.054, 0], [-0.105, -0.105, 0.012]]) {
        const a = V3(-0.05, BB.y + y0, BB.z), b = V3(-0.05, RH.y + y1, RH.z + z1);
        add(tubeGeo(a, b, 0.0045, 0.0045, 4), M.chain);
    }
    return mergeGeometries(parts);
}

function buildWheel(segs) {
    const parts = [], rs = segs > 6 ? 48 : 28;
    const add = (g, m) => parts.push(paint(g, m));
    const ty = new THREE.TorusGeometry(WHEEL_R - 0.014, 0.0145, segs > 6 ? 10 : 6, rs); ty.rotateY(Math.PI / 2); add(ty, M.tyre);
    // deep-section carbon rim (50 mm): two side walls with a light decal arc each side, plus the tyre bed
    for (const sx of [-1, 1]) {
        const w = new THREE.RingGeometry(0.272, 0.322, rs, 1); w.rotateY(sx * Math.PI / 2); w.translate(sx * 0.0118, 0, 0); add(w, M.rim);
        for (const a0 of [0.3, Math.PI + 0.3]) {
            const d = new THREE.RingGeometry(0.29, 0.305, 10, 1, a0, 0.9); d.rotateY(sx * Math.PI / 2); d.translate(sx * 0.0121, 0, 0); add(d, M.rimLogo);
        }
    }
    const bed = new THREE.CylinderGeometry(0.272, 0.272, 0.02, rs, 1, true); bed.rotateZ(Math.PI / 2); add(bed, M.rim);
    const hub = new THREE.CylinderGeometry(0.02, 0.02, 0.1, 10); hub.rotateZ(Math.PI / 2); add(hub, M.hub);
    for (let k = 0; k < 20; k++) {    // bladed spokes, laced to alternate flanges
        const a = k / 20 * Math.PI * 2, sx = k % 2 ? 1 : -1;
        add(tubeGeo(V3(0.03 * sx, Math.sin(a) * 0.022, Math.cos(a) * 0.022), V3(0.005 * sx, Math.sin(a) * 0.272, Math.cos(a) * 0.272), 0.0018, 0.0018, 3), M.spoke);
    }
    return mergeGeometries(parts);
}

function buildCranks() {   // rotates about X at the bottom bracket; crank angle 0 = right pedal at the top
    const parts = [];
    const add = (g, m) => parts.push(paint(g, m));
    const ring = new THREE.CylinderGeometry(0.105, 0.105, 0.005, 40); ring.rotateZ(Math.PI / 2); ring.translate(-0.05, 0, 0); add(ring, M.darkAlloy);
    const teeth = new THREE.CylinderGeometry(0.108, 0.108, 0.003, 40, 1, true); teeth.rotateZ(Math.PI / 2); teeth.translate(-0.05, 0, 0); add(teeth, M.alloy);
    const ring2 = new THREE.CylinderGeometry(0.082, 0.082, 0.006, 28); ring2.rotateZ(Math.PI / 2); ring2.translate(-0.042, 0, 0); add(ring2, M.gloss);
    add(tubeGeo(V3(-0.075, 0, 0), V3(0.075, 0, 0), 0.02, 0.02, 10), M.gloss);   // spindle shell
    for (const sx of [-1, 1]) {
        const s = sx < 0 ? 1 : -1;   // right crank (−X) points up at angle 0, left crank down
        add(aeroTube(V3(0.062 * sx, 0, 0), V3(0.07 * sx, CRANK * s, 0), 0.009, 0.015, 8), M.gloss);
        add(boxAt(0.07, 0.014, 0.075, V3(0.11 * sx, CRANK * s, 0)), M.black);       // pedal body
        add(boxAt(0.05, 0.004, 0.05, V3(0.11 * sx, CRANK * s + 0.009, 0)), M.alloy);  // cleat plate
    }
    return mergeGeometries(parts);
}

// Helmet and glasses, built in the body's bind space around the head (dimensions from the mesh).
function buildHelmet(h, segs) {
    const parts = [];
    const add = (g, m) => parts.push(paint(g, m));
    const W = h.halfW + 0.02, Lf = h.brow - h.cz + 0.025, Lb = h.cz - h.back + 0.03, H = 0.105;
    const shell = new THREE.SphereGeometry(1, segs > 6 ? 40 : 24, segs > 6 ? 14 : 9, 0, Math.PI * 2, 0, Math.PI * 0.56);
    const base = h.top - H + 0.02;
    const shapeP = (x, y, z) => { const back = z < 0 ? -z : 0; return V3(x * W, base + y * (H - back * 0.012) - back * 0.018, h.cz + z * (z < 0 ? Lb : Lf)); };
    const p = shell.attributes.position, unitY = new THREE.Float32BufferAttribute(Float32Array.from({ length: p.count }, (_, i) => p.getY(i)), 1);
    for (let i = 0; i < p.count; i++) { const v = shapeP(p.getX(i), p.getY(i), p.getZ(i)); p.setXYZ(i, v.x, v.y, v.z); }
    shell.computeVertexNormals(); shell.setAttribute('uy', unitY);
    const flat = shell.toNonIndexed(), uy = flat.attributes.uy;
    const sg = paint(flat, M.helmet), col = sg.attributes.color, pb = sg.attributes.pbr, acc = srgb(M.accent[0]);
    // orange lower rim: whole rows of the sphere below a ring, so the edge is clean
    const rows = segs > 6 ? 14 : 9, ringY = Math.cos(Math.PI * 0.56 * (rows - 1) / rows);
    for (let i = 0; i < col.count; i += 3) {
        if ((uy.getX(i) + uy.getX(i + 1) + uy.getX(i + 2)) / 3 < ringY) for (let k = 0; k < 3; k++) { col.setXYZ(i + k, acc.r, acc.g, acc.b); pb.setXYZ(i + k, 0.35, 0.1, 1); }
    }
    parts.push(sg);
    // vents: dark grooves along the shell from the brow over the top to the tail
    for (const u of [-0.62, -0.3, 0, 0.3, 0.62]) {
        const pts = [];
        for (let k = 0; k <= 10; k++) {
            const th = 0.55 + k / 10 * (Math.abs(u) > 0.5 ? 1.5 : 1.85), r = Math.cos(Math.asin(u * 0.85));
            pts.push(shapeP(u * 0.85 * 0.975, r * Math.sin(th) * 0.975, r * Math.cos(th) * 0.975));
        }
        add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 12, Math.abs(u) > 0.5 ? 0.0045 : 0.006, 4, false), M.vent);
    }
    // wrap-around glasses: mirrored lens and a thin frame
    const lr = h.front - h.cz + 0.004;
    const lens = new THREE.CylinderGeometry(lr, lr, 0.04, 20, 1, true, -0.8, 1.6);
    lens.translate(0, h.eyeY, h.cz); add(lens, M.lens);
    const fr = new THREE.TorusGeometry(lr + 0.002, 0.0035, 4, 20, 1.6); fr.rotateX(Math.PI / 2); fr.rotateY(Math.PI / 2 - 0.8);
    fr.translate(0, h.eyeY + 0.02, h.cz); add(fr, M.glassFrame);
    for (const sx of [-1, 1]) {
        add(tubeGeo(V3(Math.sin(0.8) * lr * sx, h.eyeY + 0.012, h.cz + Math.cos(0.8) * lr), V3((h.halfW + 0.004) * sx, h.eyeY + 0.016, h.cz - 0.06), 0.003, 0.003, 3), M.glassFrame);   // arms
        add(tubeGeo(V3((h.halfW + 0.012) * sx, h.top - H + 0.025, h.cz + 0.01), V3((h.halfW - 0.005) * sx, h.eyeY - 0.1, h.cz + 0.02), 0.004, 0.004, 3), M.strap);       // straps
    }
    return mergeGeometries(parts);
}

// Road shoe around the foot's bind-space bounding box: flat sole, tapered toe, a light strap and heel.
function buildShoe(box, topY, segs) {
    const g = new THREE.SphereGeometry(1, segs > 6 ? 16 : 10, segs > 6 ? 10 : 6), p = g.attributes.position;
    const c = box.getCenter(new THREE.Vector3()), hx = (box.max.x - box.min.x) / 2 + 0.008, hz = (box.max.z - box.min.z) / 2 + 0.01;
    const sole = box.min.y - 0.006, hy = (topY + 0.012 - sole) / 1.4;
    for (let i = 0; i < p.count; i++) {
        let x = p.getX(i), y = Math.max(p.getY(i), -0.4), z = p.getZ(i);
        x *= z > 0 ? 1 - 0.3 * z * z : 1; y *= z > 0.2 ? 1 - 0.35 * (z - 0.2) : 1;
        p.setXYZ(i, c.x + x * hx, sole + (y + 0.4) * hy, c.z + z * hz);
    }
    g.computeVertexNormals();
    // colour by the triangle's position on the unit sphere (rows and meridians), so edges follow the mesh lines
    const flat = g.toNonIndexed(), sg = paint(flat, M.shoe), col = sg.attributes.color, pb = sg.attributes.pbr, pp = sg.attributes.position;
    const white = srgb(M.shoeStrap[0]), dark = srgb(M.sole[0]);
    for (let i = 0; i < col.count; i += 3) {
        let y = 0, z = 0; for (let k = 0; k < 3; k++) { y += (pp.getY(i + k) - sole) / (3 * hy) - 0.4 / 3; z += (pp.getZ(i + k) - c.z) / (3 * hz); }
        const m = y < -0.3 ? [dark, M.sole] : z < -0.72 && y > 0 ? [white, M.shoeStrap] : null;
        if (m) for (let k = 0; k < 3; k++) { col.setXYZ(i + k, m[0].r, m[0].g, m[0].b); pb.setXYZ(i + k, m[1][1], m[1][2], m[1][3]); }
    }
    return sg;
}

// A soft sky/ground gradient for reflections on the rider's materials only (the scene has no environment map).
function riderEnv() {
    const w = 64, hgt = 32, d = new Uint8Array(w * hgt * 4);
    for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) {
        const v = 1 - y / (hgt - 1), e = v * 2 - 1;   // +1 zenith, −1 nadir
        const sky = [150, 185, 225], hor = [225, 232, 238], gnd = [92, 96, 84];
        const c = e > 0 ? sky.map((s, i) => hor[i] + (s - hor[i]) * Math.pow(e, 0.6)) : gnd.map((g, i) => hor[i] + (g - hor[i]) * Math.min(1, -e * 4));
        d.set([c[0], c[1], c[2], 255], (y * w + x) * 4);
    }
    const t = new THREE.DataTexture(d, w, hgt); t.mapping = THREE.EquirectangularReflectionMapping; t.colorSpace = THREE.SRGBColorSpace;
    t.magFilter = t.minFilter = THREE.LinearFilter; t.flipY = true; t.needsUpdate = true;
    return t;
}

// Shared material for bike, wheels, cranks and helmet: colour and (roughness, metalness, clear coat) per vertex.
function gearMaterial(q, env) {
    const physical = q.physical;
    const mat = physical
        ? new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 1, metalness: 1, clearcoat: 1, clearcoatRoughness: 0.06, envMap: env, envMapIntensity: 0.9 })
        : new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 1, envMap: env, envMapIntensity: 0.7 });
    mat.onBeforeCompile = sh => {
        sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute vec3 pbr;\nvarying vec3 vPbr;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPbr = pbr;');
        sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vPbr;')
            .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vPbr.x;')
            .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vPbr.y;')
            .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\n#ifdef USE_CLEARCOAT\nmaterial.clearcoat *= vPbr.z;\n#endif');
    };
    mat.customProgramCacheKey = () => 'cathill-gear-' + physical;
    return mat;
}

// Body material: the kit is drawn here from bind-space position/normal and the baked limb coordinates.
const KIT_GLSL = /* glsl */`
uniform vec3 kJersey, kPanel, kBand, kBib, kGripper, kSock, kShoe, kGlove, kSkin, kHair;
uniform vec4 kY;      // waist, collar, chest band, hair line (bind-space y, m)
uniform vec4 kY2;     // torso half-width, head centre z, back band y, torso centre z
uniform sampler2D kLogo;
varying vec3 vBind; varying vec3 vBindN; varying vec2 vKit;
float band(float x, float a, float b, float w) { return smoothstep(a - w, a + w, x) * (1.0 - smoothstep(b - w, b + w, x)); }
// returns colour; out: fabric (lycra) mask, skin mask, roughness, knit height
vec3 kitColor(out float fabric, out float skin, out float rough, out float knit) {
    vec3 p = vBind, n = normalize(vBindN);
    float arm = vKit.x, leg = vKit.y;
    float fw = max(fwidth(p.y), 1e-4) * 1.5;
    vec3 col; fabric = 1.0; skin = 0.0; rough = 0.62; knit = 0.0;
    // torso: jersey with side panels and a white band (chest and back) carrying the wordmark
    float fx0 = max(fwidth(p.x), 1e-4) * 1.5;
    float side = smoothstep(kY2.x - fx0, kY2.x + fx0, abs(p.x)) * (1.0 - smoothstep(kY.z - 0.08, kY.z - 0.06, p.y));
    vec3 torso = mix(kJersey, kPanel, side);
    float fx = max(fwidth(p.x), 1e-4) * 1.5;
    float chest = band(p.y, kY.z - 0.028, kY.z + 0.028, fw) * band(p.x, -0.12, 0.12, fx) * step(kY2.w, p.z);
    float backB = band(p.y, kY2.z - 0.045, kY2.z + 0.045, fw) * band(p.x, -0.15, 0.15, fx) * step(p.z, kY2.w - 0.02);
    torso = mix(torso, kBand, max(chest, backB));
#ifdef KIT_LOGO
    vec2 luv = p.z > kY2.w ? vec2(0.5 + p.x / 0.2, 0.5 - (p.y - kY.z) / 0.05) : vec2(0.5 - p.x / 0.28, 0.5 - (p.y - kY2.z) / 0.07);
    float logo = texture2D(kLogo, clamp(luv, 0.0, 1.0)).r * step(0.0, luv.x) * step(luv.x, 1.0) * step(0.0, luv.y) * step(luv.y, 1.0) * max(chest, backB);
    torso = mix(torso, kJersey * 0.92, logo);
#endif
    // seams: thin darker lines at the panel edges and around the shoulders
    float seam = (1.0 - smoothstep(0.0, 0.004, abs(abs(p.x) - kY2.x))) * (1.0 - smoothstep(kY.z - 0.08, kY.z - 0.06, p.y));
    torso *= 1.0 - 0.25 * seam; knit -= seam * 0.6;
    if (p.y > kY.y) {                 // neck and head: skin, short hair at the back and sides
        col = kSkin; skin = 1.0; fabric = 0.0; rough = 0.55;
        float hair = smoothstep(kY.w - 0.01, kY.w + 0.01, p.y) * smoothstep(0.35, 0.15, (p.z - kY2.y) / 0.1 + n.z * 0.5);
        col = mix(col, kHair, hair); rough = mix(rough, 0.8, hair); skin *= 1.0 - hair;
    } else if (p.y > kY.x) col = torso;
    else { col = kBib; rough = 0.5; }
    if (arm > -0.5) {                 // 0 shoulder .. 1 elbow .. 2 wrist .. 3 fingertips
        float a = max(arm, 0.0), w = fwidth(a) * 1.2 + 1e-3;
        col = mix(kJersey, kPanel, smoothstep(0.62, 0.72, abs(n.x)) * 0.0);
        col = mix(col, kPanel, band(a, 0.5, 0.58, w));
        float bare = smoothstep(0.58 - w, 0.58 + w, a);
        col = mix(col, kSkin, bare); skin = bare; fabric = 1.0 - bare; rough = mix(0.62, 0.55, bare);
        float glove = smoothstep(1.9 - w, 1.9 + w, a);
        col = mix(col, kGlove, glove); skin *= 1.0 - glove; rough = mix(rough, 0.7, glove);
    }
    if (leg > -0.5) {                 // 0 hip .. 1 knee .. 2 ankle .. 3 toes
        float l = max(leg, 0.0), w = fwidth(l) * 1.2 + 1e-3;
        col = kBib; rough = 0.5; fabric = 1.0; skin = 0.0;
        col = mix(col, kGripper, band(l, 0.76, 0.82, w));
        float bare = smoothstep(0.82 - w, 0.82 + w, l);
        col = mix(col, kSkin, bare); skin = bare; fabric = 1.0 - bare; rough = mix(rough, 0.55, bare);
        float sock = smoothstep(1.72 - w, 1.72 + w, l);
        col = mix(col, kSock, sock); skin *= 1.0 - sock; fabric = max(fabric, sock); rough = mix(rough, 0.75, sock);
        float shoe = smoothstep(1.97 - w, 1.97 + w, l);
        col = mix(col, kShoe, shoe); fabric *= 1.0 - shoe; rough = mix(rough, 0.32, shoe);
    }
    // knit: fine crossed ribs in bind space, faded out before they alias
    float fade = 1.0 - smoothstep(0.0006, 0.0018, fw);
    knit += fabric * fade * (sin(p.x * 1400.0 + p.y * 700.0) * sin(p.y * 1400.0 - p.z * 700.0));
    return col;
}
`;
function kitMaterial(q, env, uniforms) {
    const physical = q.physical;
    const mat = physical
        ? new THREE.MeshPhysicalMaterial({ roughness: 0.6, metalness: 0, envMap: env, envMapIntensity: 0.45, ...(q.sheen ? { sheen: 1, sheenRoughness: 0.42, sheenColor: new THREE.Color(0.32, 0.32, 0.32) } : {}) })
        : new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0, envMap: env, envMapIntensity: 0.35 });
    if (q.detail) mat.defines = { KIT_LOGO: '', KIT_KNIT: '' };
    mat.onBeforeCompile = sh => {
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute vec2 _kit;\nvarying vec3 vBind; varying vec3 vBindN; varying vec2 vKit;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBind = position; vBindN = normal; vKit = _kit;');
        sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + KIT_GLSL)
            .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'float kFabric, kSkinM, kRough, kKnit;\nvec4 diffuseColor = vec4( kitColor(kFabric, kSkinM, kRough, kKnit), opacity );')
            .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = kRough;')
            .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
#ifdef KIT_KNIT
{   // bump from the knit height (same maths as three's perturbNormalArb)
    vec3 dpx = dFdx(-vViewPosition), dpy = dFdy(-vViewPosition);
    float h = kKnit * 0.00012, hx = dFdx(h), hy = dFdy(h);
    vec3 r1 = cross(dpy, normal), r2 = cross(normal, dpx); float det = dot(dpx, r1);
    normal = normalize(abs(det) * normal - sign(det) * (hx * r1 + hy * r2));
}
#endif`)
            .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\n#ifdef USE_SHEEN\nmaterial.sheenColor *= kFabric;\n#endif')
            .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
// skin: a warm wrap/scatter term so it does not read as painted plastic in the shade
reflectedLight.indirectDiffuse += kSkinM * diffuseColor.rgb * vec3(0.30, 0.11, 0.07) * (0.6 + 0.4 * (1.0 - abs(dot(normal, normalize(vViewPosition)))));`);
    };
    mat.customProgramCacheKey = () => `cathill-kit-${physical}-${!!q.sheen}-${!!q.detail}`;
    return mat;
}
function logoTexture() {
    const c = document.createElement('canvas'); c.width = 256; c.height = 64;
    const g = c.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, 256, 64);
    g.fillStyle = '#fff'; g.font = 'bold 50px Helvetica, Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.save(); g.translate(128, 34); g.scale(1, -1); g.translate(-128, -34); g.fillText('CATHILL', 128, 34); g.restore();
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.NoColorSpace; t.flipY = true; return t;
}
function contactShadow() {
    const c = document.createElement('canvas'); c.width = 64; c.height = 128;
    const g = c.getContext('2d'), gr = g.createRadialGradient(32, 64, 2, 32, 64, 32);
    gr.addColorStop(0, 'rgba(0,0,0,0.75)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.35)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.setTransform(1, 0, 0, 2, 0, -64); g.fillStyle = gr; g.fillRect(0, 0, 64, 128);
    const t = new THREE.CanvasTexture(c);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 1.75), new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false, opacity: 0.55, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, color: 0x000000 }));
    m.rotation.x = -Math.PI / 2; m.position.set(0, 0.004, 0.1); m.renderOrder = 1;
    return m;
}

const RIDER_HIGH = { physical: true, sheen: true, detail: true, segs: 10 };
export function createRider(q = RIDER_HIGH) {
    const rider = new THREE.Group(), bike = new THREE.Group(); rider.add(bike); rider.rotation.order = 'YXZ';
    const body = new THREE.Group(); bike.add(body);   // kept for world.js (it rocks body.rotation.x)
    const env = riderEnv();
    const kitUniforms = {
        kJersey: { value: srgb(KIT.jersey) }, kPanel: { value: srgb(KIT.panel) }, kBand: { value: srgb(KIT.band) }, kBib: { value: srgb(KIT.bib) },
        kGripper: { value: srgb(KIT.gripper) }, kSock: { value: srgb(KIT.sock) }, kShoe: { value: srgb(KIT.shoe) }, kGlove: { value: srgb(KIT.glove) },
        kSkin: { value: srgb(KIT.skin) }, kHair: { value: srgb(KIT.hair) }, kY: { value: new THREE.Vector4() }, kY2: { value: new THREE.Vector4() }, kLogo: { value: logoTexture() },
    };
    const mats = {}, matFor = (kind, c) => mats[kind + JSON.stringify(c)] ||= kind === 'kit' ? kitMaterial(c, env, kitUniforms) : gearMaterial(c, env);

    // pedalling geometry: hip joint placed so the leg is ~96 % extended at the bottom of the stroke
    const LEG = 0.829, FOOT = 0.17, SOLE = 0.06;
    const ankleAt = (pedal, beta) => pedal.clone()
        .addScaledVector(V3(0, -Math.sin(beta), Math.cos(beta)), -FOOT).addScaledVector(V3(0, Math.cos(beta), Math.sin(beta)), SOLE);
    const bottom = ankleAt(V3(0, BB.y - CRANK, BB.z), 0.42);
    let d = 0.6; for (let k = 0; k < 40; k++) { const h = BB.clone().addScaledVector(SEAT_DIR, d); if (h.distanceTo(bottom) < 0.962 * LEG) d += 0.005; else break; }
    const HIP = BB.clone().addScaledVector(SEAT_DIR, d);          // midpoint between the hip joints, seated
    const saddleTop = HIP.clone().add(V3(0, -0.075, -0.01));
    // out of the saddle: hips over the saddle nose, high enough that the leg is nearly straight at the bottom
    const HIP_UP = V3(0, 0, HIP.z + 0.2); { const bot = ankleAt(V3(0, BB.y - CRANK, BB.z), 0.55); let y = HIP.y; while (V3(0, y, HIP_UP.z).distanceTo(bot) < 0.985 * LEG && y < 1.4) y += 0.004; HIP_UP.y = y; }

    const segs = q.segs || 10;
    const bikeMesh = new THREE.Mesh(buildBike(saddleTop, segs), matFor('gear', q)); bike.add(bikeMesh);
    const wheelGeo = buildWheel(segs), wheels = [];
    for (const hub of [RH, FH]) { const w = new THREE.Mesh(wheelGeo, bikeMesh.material); w.position.copy(hub); bike.add(w); wheels.push(w); }
    const cranks = new THREE.Mesh(buildCranks(), bikeMesh.material); cranks.position.copy(BB); bike.add(cranks);
    const shadowBlob = contactShadow(), shadowRoll = new THREE.Group(); shadowRoll.add(shadowBlob); rider.add(shadowRoll);

    // ── body, loaded async; until then the bike rides alone ──
    let rig = null, gear = null;
    const tmpM = new THREE.Matrix4(), tmpV = new THREE.Vector3(), rigInv = new THREE.Matrix4();
    const ready = new Promise(res => new GLTFLoader().load(RIDER_URL.href, gltf => {
        try { rig = setupRig(gltf); bike.add(rig.root); setShadow(castShadows); poseAll(lastCrank); }
        catch (e) { console.warn('CATHILL World: rider model failed', e); rig = null; }
        res();
    }, undefined, e => { console.warn('CATHILL World: rider model unavailable', e); res(); }));

    function setupRig(gltf) {
        const root = gltf.scene;
        let mesh = null; root.traverse(o => { if (o.isSkinnedMesh) mesh = o; o.frustumCulled = false; });
        // GLTFLoader sanitises node names ('DEF-thigh.L' → 'DEF-thighL'), so keys are normalised
        const nk = k => typeof k === 'string' ? k.replace('DEF-', '').replace(/[.]/g, '') : k;
        const norm = o => new Proxy(o, { get: (t, k) => t[nk(k)], set: (t, k, v) => { t[nk(k)] = v; return true; } });
        const sk = mesh.skeleton, bones = norm({}), bind = norm({});
        for (const b of sk.bones) bones[b.name] = b;
        sk.bones.forEach((b, i) => {
            const m = new THREE.Matrix4().copy(sk.boneInverses[i]).invert(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
            m.decompose(p, q, s); bind[b.name] = { p, q };
        });
        const J = n => bind[n].p;
        mesh.material = matFor('kit', q);
        // landmarks for the kit shader and the helmet, from the head vertices (dominant bone = head)
        const g = mesh.geometry, P = g.attributes.position, SI = g.attributes.skinIndex, SW = g.attributes.skinWeight;
        const headIdx = sk.bones.indexOf(bones.head);
        const hb = { halfW: 0, top: -1e9, front: -1e9, back: 1e9, brow: -1e9 };
        for (let i = 0; i < P.count; i++) {
            if (SI.getX(i) !== headIdx || SW.getX(i) < 0.6) continue;
            const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
            hb.halfW = Math.max(hb.halfW, Math.abs(x)); hb.top = Math.max(hb.top, y); hb.back = Math.min(hb.back, z);
            if (y > hb.top - 0.16) hb.front = Math.max(hb.front, z);
            if (y > hb.top - 0.09) hb.brow = Math.max(hb.brow, z);
        }
        hb.cz = (hb.brow + hb.back) / 2; hb.eyeY = hb.top - 0.112; hb.halfW = Math.min(hb.halfW, 0.085);
        const chestY = J('spine.003').y + (J('neck').y - J('spine.003').y) * 0.35;
        kitUniforms.kY.value.set(J('hips').y - 0.035, J('neck').y + 0.045, chestY, hb.eyeY + 0.035);
        kitUniforms.kY2.value.set(0.128, hb.cz, chestY - 0.02, J("spine.003").z);
        // helmet + glasses (head bone) and shoes (foot bones): one skinned mesh on the body's skeleton
        const bi = n => sk.bones.indexOf(bones[n]), skinTo = (geo, b) => {
            const n = geo.attributes.position.count;
            geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(n * 4).map((_, i) => i % 4 ? 0 : b), 4));
            geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Float32Array(n * 4).map((_, i) => i % 4 ? 0 : 1), 4));
            return geo;
        };
        const gearParts = [skinTo(buildHelmet(hb, segs), bi('head'))];
        for (const s of ['L', 'R']) {
            const fb = [bi('foot.' + s), bi('toe.' + s)], topY = J('foot.' + s).y + 0.005, box = new THREE.Box3();
            for (let i = 0; i < P.count; i++) if (fb.includes(SI.getX(i)) && SW.getX(i) > 0.5 && P.getY(i) < topY) box.expandByPoint(tmpV.fromBufferAttribute(P, i));
            gearParts.push(skinTo(buildShoe(box, topY, segs), fb[0]));
        }
        gear = new THREE.SkinnedMesh(mergeGeometries(gearParts), matFor('gear', q));
        gear.frustumCulled = false; mesh.parent.add(gear); gear.bind(sk, mesh.bindMatrix);

        // chain descriptors: bind direction and bind hinge per bone
        const dirB = (a, b) => J(b).clone().sub(J(a)).normalize();
        const legs = ['L', 'R'].map(s => {
            const th = dirB('thigh.' + s, 'shin.' + s), sh = dirB('shin.' + s, 'foot.' + s), ft = dirB('foot.' + s, 'toe.' + s);
            return { s, sx: s === 'L' ? 1 : -1, thigh: bones['thigh.' + s], shin: bones['shin.' + s], foot: bones['foot.' + s],
                l1: J('thigh.' + s).distanceTo(J('shin.' + s)), l2: J('shin.' + s).distanceTo(J('foot.' + s)),
                bTh: [th, th.clone().cross(V3(0, 0, 1)).normalize()], bSh: [sh, sh.clone().cross(V3(0, 0, 1)).normalize()], bFt: [ft, V3(1, 0, 0)] };
        });
        const arms = ['L', 'R'].map(s => {
            const ua = dirB('upper_arm.' + s, 'forearm.' + s), fa = dirB('forearm.' + s, 'hand.' + s), hd = dirB('hand.' + s, 'f_middle.01.' + s);
            const palm = hd.clone().cross(V3(0, 0, 1)).multiplyScalar(s === 'L' ? 1 : -1).normalize();   // A-pose: palm faces the thigh
            return { s, sx: s === 'L' ? 1 : -1, shoulder: bones['shoulder.' + s], upper: bones['upper_arm.' + s], fore: bones['forearm.' + s], hand: bones['hand.' + s],
                l1: J('upper_arm.' + s).distanceTo(J('forearm.' + s)), l2: J('forearm.' + s).distanceTo(J('hand.' + s)),
                bUa: [ua, ua.clone().cross(V3(0, 0, -1)).normalize()], bFa: [fa, fa.clone().cross(V3(0, 0, -1)).normalize()], bHd: [hd, palm] };
        });
        const bShoulder = {}; for (const s of ['L', 'R']) bShoulder[s] = [dirB('shoulder.' + s, 'upper_arm.' + s), V3(0, 0, 1)];
        const spine = ['hips', 'spine.001', 'spine.002', 'spine.003', 'neck', 'head'].map((n, i, arr) => {
            const a = i < arr.length - 1 ? dirB(n, arr[i + 1]) : V3(0, 1, 0);
            return { n, bone: bones[n], b: [a, V3(1, 0, 0)] };
        });
        const midThighBind = J('thigh.L').clone().add(J('thigh.R')).multiplyScalar(0.5).sub(J('hips'));
        return { root, mesh, bones, bind, legs, arms, spine, bShoulder, midThighBind };
    }

    // Rotation taking the bind frame (a_b, h_b) onto the target frame (a_t, h_t).
    const frame = (a, h, out) => {
        const x = a.clone().normalize(), y = h.clone().addScaledVector(x, -h.dot(x)).normalize(), z = x.clone().cross(y);
        return out.makeBasis(x, y, z);
    };
    const mB = new THREE.Matrix4(), mT = new THREE.Matrix4(), qD = new THREE.Quaternion();
    function delta(bindFrame, a, h) { frame(bindFrame[0], bindFrame[1], mB); frame(a, h, mT); return qD.setFromRotationMatrix(mT.multiply(mB.transpose())).clone(); }
    // Sets a bone so that its rig-space rotation is delta * bindRotation (and optionally its rig-space position).
    function setBone(bone, name, dq, pos) {
        const parent = bone.parent; parent.updateWorldMatrix(true, false);
        rigInv.copy(rig.root.matrixWorld).invert();
        const pm = tmpM.multiplyMatrices(rigInv, parent.matrixWorld), pq = new THREE.Quaternion(), pp = new THREE.Vector3(), ps = new THREE.Vector3();
        pm.decompose(pp, pq, ps);
        const want = dq.clone().multiply(rig.bind[name].q);
        bone.quaternion.copy(pq.invert().multiply(want));
        if (pos) bone.position.copy(pos.clone().applyMatrix4(pm.invert()));
        bone.updateMatrixWorld(true);
    }
    function rigPos(bone) { bone.updateWorldMatrix(true, false); rigInv.copy(rig.root.matrixWorld).invert(); return tmpV.setFromMatrixPosition(bone.matrixWorld).applyMatrix4(rigInv).clone(); }
    // two-bone IK: returns the middle joint for root a, end b, lengths l1, l2, pole direction
    function ik(a, b, l1, l2, pole) {
        const ab = b.clone().sub(a), dd = clamp(ab.length(), 0.05, (l1 + l2) * 0.999), dir = ab.normalize();
        const cosA = clamp((l1 * l1 + dd * dd - l2 * l2) / (2 * l1 * dd), -1, 1);
        const perp = pole.clone().addScaledVector(dir, -pole.dot(dir)).normalize();
        return { mid: a.clone().addScaledVector(dir, cosA * l1).addScaledVector(perp, Math.sqrt(1 - cosA * cosA) * l1), end: a.clone().addScaledVector(dir, dd), perp };
    }

    // ── motion state, driven by update() ──
    let lastCrank = 0, effort = 0, stand = 0, tops = 0, t = 0, bob = 0;
    let look = 0, lookT = 0, lookNext = 4, nod = 0;
    // spine bone angles from vertical (rad), pelvis → head: seated on the hoods, seated on the tops, standing
    const LEAN_HOODS = [0.95, 1.12, 1.22, 1.28, 0.7, 0.05];
    const LEAN_TOPS = [0.82, 0.95, 1.02, 1.06, 0.55, 0.0];
    const LEAN_STAND = [0.7, 0.92, 1.08, 1.16, 0.65, 0.1];
    const SHOULDER_PROTRACT = 0.45;
    const zAxis = V3(0, 0, 1);
    function poseAll(crank) {
        if (!rig) return;
        const s = stand, sn = Math.sin(crank);
        // the bike rocks under a standing rider; the body stays upright in the world (rig lives in bike space)
        const rockA = -0.13 * s * sn;
        bike.rotation.z = rockA;
        const toBike = v => v.applyAxisAngle(zAxis, -rockA);
        const lean = i => { const a = LEAN_HOODS[i] + (LEAN_TOPS[i] - LEAN_HOODS[i]) * tops; return a + (LEAN_STAND[i] - a) * s; };
        // pelvis: on the saddle rolling with the stroke, or above the saddle nose swaying over the downstroke pedal
        const roll = sn * (0.012 + 0.03 * effort) * (1 - s) + sn * 0.06 * s;
        const hip = HIP.clone().lerp(HIP_UP, s).add(V3(-0.035 * s * sn, -0.012 * s * Math.abs(Math.cos(crank)), 0));
        toBike(hip);
        const bobA = bob * (1 - s * 0.5);
        const hipsDir = toBike(V3(0, Math.cos(lean(0)), Math.sin(lean(0)))), lat = toBike(V3(Math.cos(roll), Math.sin(roll), 0));
        const dHips = delta(rig.spine[0].b, hipsDir, lat);
        setBone(rig.bones.hips, 'hips', dHips, hip.clone().sub(rig.midThighBind.clone().applyQuaternion(dHips)));
        for (let i = 1; i < rig.spine.length; i++) {
            const sp = rig.spine[i], last = i >= 4;
            let a = lean(i) + (i < 4 ? bobA * (i / 3) : 0);
            if (last) a += (i === 5 ? nod : 0);
            const r = i < 4 ? -roll * (i / 3) * 1.2 : 0;
            let dir = V3(0, Math.cos(a), Math.sin(a)), side = V3(Math.cos(r), Math.sin(r), 0);
            if (i === 5) side.applyAxisAngle(dir, look);       // head turns about its own axis
            if (i === 4) side.applyAxisAngle(dir, look * 0.4);
            setBone(sp.bone, sp.n, delta(sp.b, toBike(dir), toBike(side)));
        }
        // shoulders follow the chest and protract towards the bars
        const L3 = lean(3), chest = toBike(V3(0, -Math.sin(L3), Math.cos(L3))), dq3 = delta(rig.spine[3].b, toBike(V3(0, Math.cos(L3), Math.sin(L3))), toBike(V3(1, 0, 0)));
        for (const A of rig.arms) {
            const bd = rig.bShoulder[A.s], dirT = bd[0].clone().applyQuaternion(dq3).addScaledVector(chest, SHOULDER_PROTRACT);
            setBone(A.shoulder, 'shoulder.' + A.s, delta(bd, dirT, bd[1].clone().applyQuaternion(dq3)));
        }
        // arms: hands on the hoods, or on the tops next to the stem; elbows out and down
        for (const A of rig.arms) {
            const sh = rigPos(A.upper);
            const hood = HOOD.clone().setX(HOOD.x * A.sx).add(V3(-0.012 * A.sx, 0.03, -0.05));
            const top = V3(0.13 * A.sx, BAR.y + 0.03, BAR.z + 0.005);
            const wrist = hood.lerp(top, tops * (1 - s));
            const { mid, end, perp } = ik(sh, wrist, A.l1, A.l2, V3(0.45 * A.sx, -0.8, -0.25 - 0.3 * s));
            const aU = mid.clone().sub(sh).normalize(), aF = end.clone().sub(mid).normalize();
            setBone(A.upper, 'upper_arm.' + A.s, delta(A.bUa, aU, aU.clone().cross(perp)));
            setBone(A.fore, 'forearm.' + A.s, delta(A.bFa, aF, aF.clone().cross(perp)));
            // hand: fingers forward and down over the hood (or around the bar), palm facing in
            const fwd = V3(-0.05 * A.sx, -0.55 - 0.3 * tops, 1).normalize();
            setBone(A.hand, 'hand.' + A.s, delta(A.bHd, fwd, V3(-A.sx, -0.3, 0)));
        }
        // legs: ankle follows the pedal (with ankling), knee pole forward and tracking slightly in on the downstroke
        for (const L of rig.legs) {
            const ang = crank + (L.s === 'R' ? 0 : Math.PI);   // right pedal at the top for crank 0
            const pedal = V3(0.11 * L.sx * 0.82, BB.y + Math.cos(ang) * CRANK, BB.z + Math.sin(ang) * CRANK);
            const beta = 0.3 + 0.16 * Math.sin(ang + 0.6) + 0.12 * s;      // toe-down angle of the foot (more when standing)
            const hip = rigPos(L.thigh), ankle = ankleAt(pedal, beta);
            const knock = 0.1 - 0.13 * (0.5 + 0.5 * Math.sin(ang));
            const { mid, end, perp } = ik(hip, ankle, L.l1, L.l2, V3(knock * L.sx, 0.1, 1));
            const aT = mid.clone().sub(hip).normalize(), aS = end.clone().sub(mid).normalize();
            setBone(L.thigh, 'thigh.' + L.s, delta(L.bTh, aT, aT.clone().cross(perp)));
            setBone(L.shin, 'shin.' + L.s, delta(L.bSh, aS, aS.clone().cross(perp)));
            setBone(L.foot, 'foot.' + L.s, delta(L.bFt, V3(0, -Math.sin(beta), Math.cos(beta)), V3(1, 0, 0)));
        }
    }

    const poseLegs = crank => {
        lastCrank = crank;
        cranks.rotation.x = crank;
        bob = Math.sin(crank * 2) * (0.006 + 0.018 * effort);
        poseAll(crank);
    };
    // per-frame state from world.js: speed (m/s), cadence, power, grade (%), lean (rad), running
    let standWant = false;
    const update = (dt, st = {}) => {
        t += dt;
        const run = st.running !== false && (st.cadence || 0) > 20;
        const e = clamp(((st.power || 0) - 150) / 350, 0, 1) * (run ? 1 : 0);
        effort += (e - effort) * (1 - Math.exp(-dt * 2));
        // out of the saddle on steep grades at high power (with hysteresis); hands to the tops on seated climbs
        const g = st.grade || 0, pw = st.power || 0;
        if (!standWant && run && g > 9 && pw > 330) standWant = true;
        else if (standWant && (!run || g < 7.5 || pw < 260)) standWant = false;
        stand += ((standWant ? 1 : 0) - stand) * (1 - Math.exp(-dt * 3));
        const topsWant = run && g > 5.5 && !standWant && pw < 330 ? 1 : 0;
        tops += (topsWant - tops) * (1 - Math.exp(-dt * 1.5));
        // head: looks up the road; a small glance to one side now and then, a slight nod with the stroke
        lookNext -= dt;
        if (lookNext <= 0) { lookT = Math.random() < 0.55 ? 0 : (Math.random() - 0.5) * 0.7; lookNext = 2.5 + Math.random() * 5; }
        look += (lookT - look) * (1 - Math.exp(-dt * 2.5));
        nod = Math.sin(lastCrank * 2) * 0.012 * (0.5 + effort) - (st.grade || 0) * 0.004;
        // contact shadow stays flat on the road when the bike leans into a corner
        shadowRoll.rotation.z = st.lean || 0;
    };
    // quality hooks
    let castShadows = true;
    function setShadow(on) { castShadows = on; rider.traverse(o => { if (o.isMesh) o.castShadow = on && o !== shadowBlob; }); }
    function setQuality(next) {   // materials only: geometry keeps the segment counts it was built with
        if (!next) return;
        q = next;
        const gm = matFor('gear', q);
        bikeMesh.material = gm; for (const w of wheels) w.material = gm; cranks.material = gm;
        if (gear) gear.material = gm;
        if (rig) rig.mesh.material = matFor('kit', q);
    }
    return { group: rider, bike, wheels, body, poseLegs, update, setShadow, setQuality, ready };
}
