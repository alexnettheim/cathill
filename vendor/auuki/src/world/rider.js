// CATHILL World: the rider and the bike.
//
// The bike is a procedural drop-bar road bike (1.0 m wheelbase, 700c wheels, cranks and pedals),
// merged into a handful of vertex-coloured meshes. The rider is the CC0 Quaternius mannequin
// (assets/models/rider.glb), recoloured per vertex into a cycling kit (CATHILL orange jersey, black
// bib shorts, white socks, black shoes and gloves) with a helmet and glasses on the head bone.
// The skeleton is posed procedurally every frame: pelvis on the saddle, back leaning to the hoods,
// two-bone IK for arms (to the hoods) and legs (to the pedals, from the crank angle), with a little
// ankling and a hip rock that grows with effort. No animation clips are used.
//
// Interface used by world.js: { group, wheels, body, poseLegs(crank), update(dt, state), setShadow(on) }.
// Triangles: mannequin 13.7k + bike ~4.5k + helmet ~0.5k; 6 draw calls (+6 in the shadow pass).

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clamp } from './route.js';
import { srgb, V3 } from './util.js';

const RIDER_URL = new URL('./assets/models/rider.glb', import.meta.url);

// ── bike geometry (bike space: +Z forward, +Y up, rider's right side is −X) ──
const WHEEL_R = 0.34, CRANK = 0.1725;
const ARM_SLIM = 0.38;   // fraction removed from the upper-arm girth
const BB = V3(0, 0.27, 0), RH = V3(0, WHEEL_R, -0.405), FH = V3(0, WHEEL_R, 0.595);
const SEAT_DIR = V3(0, Math.sin(THREE.MathUtils.degToRad(73.5)), -Math.cos(THREE.MathUtils.degToRad(73.5)));
const ST_TOP = BB.clone().addScaledVector(SEAT_DIR, 0.53);
const HT_TOP = V3(0, 0.835, 0.39), HT_BOT = V3(0, 0.68, 0.437);
const STEER_TOP = V3(0, 0.868, 0.381), BAR = V3(0, 0.856, 0.492);
const HOOD = V3(0.205, 0.872, 0.585);          // left hood (mirror x for the right)

const C = {
    frame: srgb(0x23272d), accent: srgb(0xff6a2b), black: srgb(0x0b0c0e), tyre: srgb(0x161616), rim: srgb(0x1a1b1e),
    silver: srgb(0xa8adb3), saddle: srgb(0x121314), tape: srgb(0x101113), bottle: srgb(0xe9ecef),
    jersey: srgb(0xff6a2b), jerseyDark: srgb(0x1c2026), bib: srgb(0x121418), skin: srgb(0xc98f6b), sock: srgb(0xeef0f2),
    shoe: srgb(0x15171a), glove: srgb(0x15171a), helmet: srgb(0xf2f3f5), lens: srgb(0x0e1116), strap: srgb(0x202328),
};

// Bakes a flat colour into a geometry (non-indexed, position + normal + color only).
function paint(g, color) {
    g = g.index ? g.toNonIndexed() : g;
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
    const n = g.attributes.position.count, col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { col[i * 3] = color.r; col[i * 3 + 1] = color.g; col[i * 3 + 2] = color.b; }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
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

function buildBike(saddleTop) {
    const parts = [];
    const add = (g, c) => parts.push(paint(g, c));
    // main triangle and rear end (tapered tubes read as a modern frame)
    add(tubeGeo(BB, HT_BOT, 0.026, 0.022), C.frame);                     // down tube
    add(tubeGeo(ST_TOP, HT_TOP, 0.016, 0.019), C.frame);                 // top tube
    add(tubeGeo(BB, ST_TOP, 0.019, 0.016), C.frame);                     // seat tube
    add(tubeGeo(HT_BOT, HT_TOP, 0.024, 0.021), C.frame);                 // head tube
    add(tubeGeo(HT_BOT.clone().lerp(HT_TOP, 0.25), HT_BOT.clone().lerp(HT_TOP, 0.75), 0.0255, 0.0235), C.accent);   // head-tube band
    for (const sx of [-1, 1]) {
        const hub = RH.clone().setX(0.062 * sx), bb = BB.clone().setX(0.035 * sx).setZ(-0.03), st = ST_TOP.clone().setX(0.018 * sx).add(V3(0, -0.035, -0.01));
        add(tubeGeo(bb, hub, 0.013, 0.009, 6), C.frame);                 // chainstays
        add(tubeGeo(st, hub, 0.010, 0.008, 6), C.frame);                 // seatstays
        const fh = FH.clone().setX(0.05 * sx), crown = HT_BOT.clone().setX(0.03 * sx).add(V3(0, -0.02, 0.006));
        const mid = crown.clone().lerp(fh, 0.5).add(V3(0, 0, 0.012));
        add(tubeGeo(crown, mid, 0.016, 0.013, 6), C.frame); add(tubeGeo(mid, fh, 0.013, 0.009, 6), C.frame);   // fork blades
    }
    add(tubeGeo(HT_BOT.clone().add(V3(0, -0.035, 0.008)), HT_BOT.clone().add(V3(0, 0.005, -0.002)), 0.034, 0.03, 8), C.frame);   // fork crown
    add(tubeGeo(HT_TOP, STEER_TOP, 0.017), C.black);                     // spacers
    add(tubeGeo(STEER_TOP.clone().add(V3(0, 0, -0.01)), BAR, 0.017, 0.016), C.black);   // stem
    // drop handlebar: one tube from the left drop end, across the tops, to the right drop end
    const half = [V3(0.21, 0.728, 0.468), V3(0.214, 0.722, 0.53), V3(0.214, 0.755, 0.585), V3(0.21, 0.818, 0.598), V3(0.205, 0.856, 0.565), V3(0.19, 0.858, 0.505), V3(0.13, 0.857, 0.493), V3(0.0, 0.856, 0.492)];
    const barPts = [...half, ...half.slice(0, -1).reverse().map(p => p.clone().setX(-p.x))];
    add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(barPts), 56, 0.0125, 6, false), C.tape);
    for (const sx of [-1, 1]) {   // brake hoods and lever blades
        add(boxAt(0.032, 0.042, 0.075, V3(HOOD.x * sx, HOOD.y - 0.006, HOOD.z), -0.35), C.black);
        add(tubeGeo(V3(HOOD.x * sx, HOOD.y - 0.01, HOOD.z + 0.035), V3(0.212 * sx, 0.765, 0.62), 0.007, 0.005, 5), C.black);
    }
    // seatpost and saddle
    const clamp0 = saddleTop.clone().add(V3(0, -0.035, -0.02));
    add(tubeGeo(ST_TOP.clone().addScaledVector(SEAT_DIR, -0.04), clamp0, 0.0135), C.black);
    const sh = new THREE.Shape();   // saddle outline seen from above (x across, y = along the bike)
    sh.moveTo(0, 0.155); sh.bezierCurveTo(0.03, 0.15, 0.025, 0.06, 0.035, 0.0); sh.bezierCurveTo(0.05, -0.06, 0.075, -0.09, 0.07, -0.115);
    sh.bezierCurveTo(0.06, -0.135, -0.06, -0.135, -0.07, -0.115); sh.bezierCurveTo(-0.075, -0.09, -0.05, -0.06, -0.035, 0.0); sh.bezierCurveTo(-0.025, 0.06, -0.03, 0.15, 0, 0.155);
    const sg = new THREE.ExtrudeGeometry(sh, { depth: 0.022, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.008, bevelSegments: 2, curveSegments: 5 });
    sg.rotateX(-Math.PI / 2); sg.translate(saddleTop.x, saddleTop.y - 0.032, saddleTop.z + 0.02);
    add(sg, C.saddle);
    // bottle on the down tube, cassette and derailleur hint, chain runs
    const dtA = BB.clone().lerp(HT_BOT, 0.28), dtB = BB.clone().lerp(HT_BOT, 0.68), nrm = V3(0, 0.95, 0.3).normalize();
    add(tubeGeo(dtA.clone().addScaledVector(nrm, 0.06), dtB.clone().addScaledVector(nrm, 0.06), 0.034, 0.034, 10), C.bottle);
    add(tubeGeo(RH.clone().setX(-0.03), RH.clone().setX(-0.055), 0.055, 0.055, 14), C.silver);
    add(tubeGeo(RH.clone().add(V3(-0.05, -0.05, 0.0)), RH.clone().add(V3(-0.05, -0.13, 0.02)), 0.012, 0.012, 5), C.black);
    add(tubeGeo(V3(-0.045, BB.y + 0.1, BB.z), V3(-0.045, RH.y + 0.055, RH.z), 0.004, 0.004, 4), C.silver);
    add(tubeGeo(V3(-0.045, BB.y - 0.1, BB.z), V3(-0.045, RH.y - 0.055, RH.z + 0.01), 0.004, 0.004, 4), C.silver);
    return mergeGeometries(parts);
}

function buildWheel() {
    const parts = [];
    const add = (g, c) => parts.push(paint(g, c));
    const ty = new THREE.TorusGeometry(WHEEL_R - 0.014, 0.0145, 8, 40); ty.rotateY(Math.PI / 2); add(ty, C.tyre);
    // deep-section carbon rim: two side walls plus the tyre bed
    for (const sx of [-1, 1]) { const w = new THREE.RingGeometry(0.262, 0.322, 40); w.rotateY(sx * Math.PI / 2); w.translate(sx * 0.0115, 0, 0); add(w, C.rim); }
    const bed = new THREE.CylinderGeometry(0.262, 0.262, 0.02, 40, 1, true); bed.rotateZ(Math.PI / 2); add(bed, C.rim);
    const hub = new THREE.CylinderGeometry(0.02, 0.02, 0.1, 10); hub.rotateZ(Math.PI / 2); add(hub, C.silver);
    for (let k = 0; k < 18; k++) {    // bladed spokes, laced to alternate flanges
        const a = k / 18 * Math.PI * 2, sx = k % 2 ? 1 : -1;
        add(tubeGeo(V3(0.03 * sx, Math.sin(a) * 0.022, Math.cos(a) * 0.022), V3(0.005 * sx, Math.sin(a) * 0.262, Math.cos(a) * 0.262), 0.0018, 0.0018, 3), C.black);
    }
    return mergeGeometries(parts);
}

function buildCranks() {   // rotates about X at the bottom bracket; crank angle 0 = right pedal at the top
    const parts = [];
    const add = (g, c) => parts.push(paint(g, c));
    const ring = new THREE.CylinderGeometry(0.105, 0.105, 0.005, 36); ring.rotateZ(Math.PI / 2); ring.translate(-0.05, 0, 0); add(ring, C.silver);
    const ring2 = new THREE.CylinderGeometry(0.082, 0.082, 0.006, 28); ring2.rotateZ(Math.PI / 2); ring2.translate(-0.042, 0, 0); add(ring2, C.black);
    add(tubeGeo(V3(-0.075, 0, 0), V3(0.075, 0, 0), 0.02, 0.02, 10), C.black);   // spindle shell
    for (const sx of [-1, 1]) {
        const s = sx < 0 ? 1 : -1;   // right crank (−X) points up at angle 0, left crank down
        add(tubeGeo(V3(0.062 * sx, 0, 0), V3(0.07 * sx, CRANK * s, 0), 0.013, 0.01, 6), C.black);
        add(boxAt(0.075, 0.016, 0.07, V3(0.11 * sx, CRANK * s, 0)), C.black);       // pedal body
    }
    return mergeGeometries(parts);
}

// Helmet and glasses, built in the mannequin's bind (T-pose) space around the head.
function buildHelmet(headTop, headZ) {
    const parts = [];
    const add = (g, c) => parts.push(paint(g, c));
    const shell = new THREE.SphereGeometry(1, 20, 10, 0, Math.PI * 2, 0, Math.PI * 0.66);
    const p = shell.attributes.position;
    for (let i = 0; i < p.count; i++) {   // aero-road shape: longer and lower at the back
        let x = p.getX(i), y = p.getY(i), z = p.getZ(i);
        const back = z < 0 ? -z : 0;
        if (z > -0.2) y = Math.max(y, -0.08 - Math.max(0, -z) * 0.6);   // keep the brow line, wrap lower at the back
        p.setXYZ(i, x * 0.128, y * (0.118 - back * 0.025), z * (z < 0 ? 0.168 : 0.146) - back * y * 0.02);
    }
    shell.computeVertexNormals();
    shell.translate(0, headTop - 0.115, headZ - 0.01);
    add(shell, C.helmet);
    const stripe = new THREE.TorusGeometry(0.129, 0.008, 4, 28, Math.PI); stripe.rotateY(Math.PI / 2); stripe.scale(1, 0.9, 1.25);
    stripe.translate(0, headTop - 0.1, headZ - 0.015); add(stripe, C.accent);
    const lens = new THREE.CylinderGeometry(0.098, 0.098, 0.034, 16, 1, true, -0.95, 1.9);
    lens.translate(0, headTop - 0.155, headZ + 0.012); add(lens, C.lens);
    for (const sx of [-1, 1]) add(tubeGeo(V3(0.085 * sx, headTop - 0.14, headZ - 0.01), V3(0.075 * sx, headTop - 0.235, headZ + 0.025), 0.004, 0.004, 3), C.strap);
    return mergeGeometries(parts);
}

export function createRider() {
    const rider = new THREE.Group(), bike = new THREE.Group(); rider.add(bike); rider.rotation.order = 'YXZ';
    const body = new THREE.Group(); bike.add(body);   // kept for world.js (it rocks body.rotation.x)
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.08 });
    const kitMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0 });

    // pedalling geometry: hip joint placed so the leg is ~96 % extended at the bottom of the stroke
    const THIGH = 0.40, SHIN = 0.429, FOOT = 0.17, SOLE = 0.06;
    const ankleAt = (pedal, beta) => pedal.clone()
        .addScaledVector(V3(0, -Math.sin(beta), Math.cos(beta)), -FOOT).addScaledVector(V3(0, Math.cos(beta), Math.sin(beta)), SOLE);
    const bottom = ankleAt(V3(0, BB.y - CRANK, BB.z), 0.42);
    let d = 0.6; for (let k = 0; k < 40; k++) { const h = BB.clone().addScaledVector(SEAT_DIR, d); if (h.distanceTo(bottom) < 0.962 * (THIGH + SHIN)) d += 0.005; else break; }
    const HIP = BB.clone().addScaledVector(SEAT_DIR, d);          // midpoint between the hip joints
    const saddleTop = HIP.clone().add(V3(0, -0.075, -0.01));

    const bikeMesh = new THREE.Mesh(buildBike(saddleTop), mat); bikeMesh.castShadow = true; bike.add(bikeMesh);
    const wheelGeo = buildWheel(), wheels = [];
    for (const hub of [RH, FH]) { const w = new THREE.Mesh(wheelGeo, mat); w.position.copy(hub); w.castShadow = true; bike.add(w); wheels.push(w); }
    const cranks = new THREE.Mesh(buildCranks(), mat); cranks.position.copy(BB); cranks.castShadow = true; bike.add(cranks);

    // ── mannequin, loaded async; until then the bike rides alone ──
    let rig = null;
    const tmpM = new THREE.Matrix4(), tmpQ = new THREE.Quaternion(), tmpV = new THREE.Vector3(), rigInv = new THREE.Matrix4();
    new GLTFLoader().load(RIDER_URL.href, gltf => {
        try { rig = setupRig(gltf, kitMat); bike.add(rig.root); setShadow(castShadows); poseAll(lastCrank, 0); }
        catch (e) { console.warn('CATHILL World: rider model failed', e); rig = null; }
    }, undefined, e => console.warn('CATHILL World: rider model unavailable', e));

    function setupRig(gltf, material) {
        const root = gltf.scene;
        let skinned = [];
        root.traverse(o => { if (o.isSkinnedMesh) skinned.push(o); });
        // GLTFLoader sanitises node names ('DEF-thigh.L' → 'DEF-thighL'), so keys are normalised
        const nk = k => typeof k === 'string' ? k.replace('DEF-', '').replace(/[.]/g, '') : k;
        const norm = o => new Proxy(o, { get: (t, k) => t[nk(k)], set: (t, k, v) => { t[nk(k)] = v; return true; } });
        const sk = skinned[0].skeleton, bones = norm({});
        for (const b of sk.bones) bones[b.name] = b;
        // bind-pose frames in rig space
        const bind = norm({});
        sk.bones.forEach((b, i) => {
            const m = new THREE.Matrix4().copy(sk.boneInverses[i]).invert(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
            m.decompose(p, q, s); bind[b.name] = { p, q };
        });
        const J = n => bind[n].p;
        // recolour the T-pose mesh into a cycling kit, by bind-pose position relative to the joints
        const knee = (J('shin.L').y + J('shin.R').y) / 2, ankle = (J('foot.L').y + J('foot.R').y) / 2;
        const hipY = (J('thigh.L').y + J('thigh.R').y) / 2, wrist = Math.abs(J('hand.L').x), elbow = Math.abs(J('forearm.L').x);
        const shoulderX = Math.abs(J('upper_arm.L').x), neckY = J('neck').y, headY = J('head').y;
        const kitColor = (x, y, z) => {
            const ax = Math.abs(x);
            if (y > neckY + 0.02 || (y > neckY - 0.03 && ax < 0.07)) return C.skin;              // head and neck
            if (ax > shoulderX + 0.03 && y > hipY + 0.2) {                                         // arms (T-pose)
                if (ax > wrist - 0.02) return C.glove;
                if (ax < shoulderX + (elbow - shoulderX) * 0.4) return ax > shoulderX + (elbow - shoulderX) * 0.33 ? C.jerseyDark : C.jersey;
                return C.skin;
            }
            if (y > hipY + 0.06) return C.jersey;                                                   // torso
            if (y > knee + 0.09) return y < knee + 0.12 ? C.jerseyDark : C.bib;                   // bib shorts, leg gripper
            if (y > ankle + 0.07) return C.skin;
            if (y > ankle - 0.02) return C.sock;
            return C.shoe;
        };
        const geos = skinned.map(m => {
            const g = m.geometry.clone(), p = g.attributes.position, col = new Float32Array(p.count * 3);
            for (let i = 0; i < p.count; i++) { const c = kitColor(p.getX(i), p.getY(i), p.getZ(i)); col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
            g.setAttribute('color', new THREE.BufferAttribute(col, 3));
            // slimmer upper arms and deltoids: the mannequin's are bulky and read as shoulder pads from behind
            const sm = (a0, a1, v) => { const t = clamp((v - a0) / (a1 - a0), 0, 1); return t * t * (3 - 2 * t); };
            for (const side of ['L', 'R']) {
                const A = J('upper_arm.' + side), B = J('forearm.' + side), sx = Math.sign(A.x);
                for (let i = 0; i < p.count; i++) {
                    const x = p.getX(i), y = p.getY(i), z = p.getZ(i), ax = x * sx;
                    if (ax < shoulderX - 0.07 || ax > elbow + 0.03 || y < hipY + 0.2) continue;
                    const f = 1 - ARM_SLIM * sm(shoulderX - 0.07, shoulderX + 0.05, ax) * (1 - sm(elbow - 0.07, elbow + 0.02, ax));
                    const t = clamp((x - A.x) / (B.x - A.x), -0.5, 1.2), cy = A.y + (B.y - A.y) * t, cz = A.z + (B.z - A.z) * t;
                    p.setXYZ(i, x, cy + (y - cy) * f, cz + (z - cz) * f);
                }
            }
            for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'color', 'skinIndex', 'skinWeight'].includes(k)) g.deleteAttribute(k);
            if (/joint/i.test(m.material.name) && g.index) {   // drop the shoulder balls: they bulge once the arms reach forward
                const sh = [J('upper_arm.L'), J('upper_arm.R')], ix = g.index.array, keep = [];
                for (let t = 0; t < ix.length; t += 3) {
                    const cx = (p.getX(ix[t]) + p.getX(ix[t + 1]) + p.getX(ix[t + 2])) / 3, cy = (p.getY(ix[t]) + p.getY(ix[t + 1]) + p.getY(ix[t + 2])) / 3, cz = (p.getZ(ix[t]) + p.getZ(ix[t + 1]) + p.getZ(ix[t + 2])) / 3;
                    if (sh.some(j => (j.x - cx) ** 2 + (j.y - cy) ** 2 + (j.z - cz) ** 2 < 0.1 * 0.1)) continue;
                    keep.push(ix[t], ix[t + 1], ix[t + 2]);
                }
                g.setIndex(keep);
            }
            return g;
        });
        const merged = mergeGeometries(geos);
        const mesh = new THREE.SkinnedMesh(merged, material);
        mesh.castShadow = true; mesh.frustumCulled = false;
        skinned[0].parent.add(mesh); mesh.bind(sk, new THREE.Matrix4());
        for (const m of skinned) m.removeFromParent();
        // helmet + glasses ride on the head bone
        let top = 0, zAt = 0; const pp = merged.attributes.position;
        for (let i = 0; i < pp.count; i++) if (pp.getY(i) > top) { top = pp.getY(i); zAt = pp.getZ(i); }
        const helmet = new THREE.Mesh(buildHelmet(top + 0.012, zAt), mat); helmet.castShadow = true;
        const headBind = new THREE.Matrix4().compose(bind.head.p, bind.head.q, V3(1, 1, 1));
        helmet.matrixAutoUpdate = false; helmet.matrix.copy(headBind.clone().invert()); bones.head.add(helmet);
        root.traverse(o => { o.frustumCulled = false; });

        // chain descriptors: bind direction and bind hinge per bone
        const dirB = (a, b) => J(b).clone().sub(J(a)).normalize();
        const legs = ['L', 'R'].map(s => {
            const th = dirB('thigh.' + s, 'shin.' + s), sh = dirB('shin.' + s, 'foot.' + s), ft = dirB('foot.' + s, 'toe.' + s);
            const hinge = th.clone().cross(V3(0, 0, 1)).normalize();     // knee bends forward
            return { s, sx: s === 'L' ? 1 : -1, thigh: bones['thigh.' + s], shin: bones['shin.' + s], foot: bones['foot.' + s],
                bTh: [th, hinge], bSh: [sh, sh.clone().cross(V3(0, 0, 1)).normalize()], bFt: [ft, V3(1, 0, 0)] };
        });
        const arms = ['L', 'R'].map(s => {
            const ua = dirB('upper_arm.' + s, 'forearm.' + s), fa = dirB('forearm.' + s, 'hand.' + s), hd = dirB('hand.' + s, 'f_middle.01.' + s);
            return { s, sx: s === 'L' ? 1 : -1, shoulder: bones['shoulder.' + s], upper: bones['upper_arm.' + s], fore: bones['forearm.' + s], hand: bones['hand.' + s],
                bUa: [ua, ua.clone().cross(V3(0, 0, -1)).normalize()], bFa: [fa, fa.clone().cross(V3(0, 0, -1)).normalize()], bHd: [hd, V3(0, -1, 0)] };
        });
        const bShoulder = {}; for (const s of ['L', 'R']) bShoulder[s] = [dirB('shoulder.' + s, 'upper_arm.' + s), V3(0, 0, 1)];
        const spine = ['hips', 'spine.001', 'spine.002', 'spine.003', 'neck', 'head'].map((n, i, arr) => {
            const a = i < arr.length - 1 ? dirB(n, arr[i + 1]) : V3(0, 1, 0).applyQuaternion(bind[n].q).normalize();
            return { n, bone: bones[n], b: [a, V3(1, 0, 0)] };
        });
        const midThighBind = J('thigh.L').clone().add(J('thigh.R')).multiplyScalar(0.5).sub(J('hips'));
        return { root, mesh, bones, bind, legs, arms, spine, bShoulder, midThighBind, armLen: J('upper_arm.L').distanceTo(J('forearm.L')) + J('forearm.L').distanceTo(J('hand.L')) };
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

    const SHOULDER_PROTRACT = 0.5;
    let lastCrank = 0, effort = 0, rock = 0;
    const LEAN = [0.8, 1.12, 1.26, 1.3, 0.85, 0.38];    // spine bone angles from vertical (rad): pelvis → head
    function poseAll(crank, sway) {
        if (!rig) return;
        // pelvis on the saddle, rolling a little with the pedal stroke
        const roll = sway, hipsDir = V3(0, Math.cos(LEAN[0]), Math.sin(LEAN[0])), lat = V3(Math.cos(roll), Math.sin(roll), 0);
        const dHips = delta(rig.spine[0].b, hipsDir, lat);
        const hipsPos = HIP.clone().sub(rig.midThighBind.clone().applyQuaternion(dHips));
        setBone(rig.bones.hips, 'hips', dHips, hipsPos);
        for (let i = 1; i < rig.spine.length; i++) {
            const sp = rig.spine[i], r = i < 4 ? -roll * (i / 3) * 1.4 : 0;
            setBone(sp.bone, sp.n, delta(sp.b, V3(0, Math.cos(LEAN[i]), Math.sin(LEAN[i])), V3(Math.cos(r), Math.sin(r), 0)));
        }
        // shoulders follow the chest and protract towards the bars
        const L3 = LEAN[3], chest = V3(0, -Math.sin(L3), Math.cos(L3)), dq3 = delta(rig.spine[3].b, V3(0, Math.cos(L3), Math.sin(L3)), V3(1, 0, 0));
        for (const A of rig.arms) {
            const bd = rig.bShoulder[A.s], dirT = bd[0].clone().applyQuaternion(dq3).addScaledVector(chest, SHOULDER_PROTRACT);
            setBone(A.shoulder, 'shoulder.' + A.s, delta(bd, dirT, bd[1].clone().applyQuaternion(dq3)));
        }
        // arms to the hoods, elbows out and down
        for (const A of rig.arms) {
            const sh = rigPos(A.upper), wrist = HOOD.clone().setX(HOOD.x * A.sx).add(V3(-0.012 * A.sx, 0.03, -0.055));
            const l1 = rig.bind['upper_arm.' + A.s].p.distanceTo(rig.bind['forearm.' + A.s].p), l2 = rig.bind['forearm.' + A.s].p.distanceTo(rig.bind['hand.' + A.s].p);
            const { mid, end, perp } = ik(sh, wrist, l1, l2, V3(0.3 * A.sx, -0.85, -0.3));
            const aU = mid.clone().sub(sh).normalize(), aF = end.clone().sub(mid).normalize();
            setBone(A.upper, 'upper_arm.' + A.s, delta(A.bUa, aU, aU.clone().cross(perp)));
            setBone(A.fore, 'forearm.' + A.s, delta(A.bFa, aF, aF.clone().cross(perp)));
            setBone(A.hand, 'hand.' + A.s, delta(A.bHd, V3(-0.05 * A.sx, -0.55, 1).normalize(), V3(-0.5 * A.sx, -0.6, -0.2)));
        }
        // legs: ankle follows the pedal (with ankling), knee pole forward and slightly out
        for (const L of rig.legs) {
            const ang = crank + (L.s === 'R' ? 0 : Math.PI);   // right pedal at the top for crank 0
            const pedal = V3(0.11 * L.sx * 0.82, BB.y + Math.cos(ang) * CRANK, BB.z + Math.sin(ang) * CRANK);
            const beta = 0.3 + 0.16 * Math.sin(ang + 0.6);      // toe-down angle of the foot
            const hip = rigPos(L.thigh), ankle = ankleAt(pedal, beta);
            const { mid, end, perp } = ik(hip, ankle, THIGH, SHIN, V3(0.12 * L.sx, 0.1, 1));
            const aT = mid.clone().sub(hip).normalize(), aS = end.clone().sub(mid).normalize();
            setBone(L.thigh, 'thigh.' + L.s, delta(L.bTh, aT, aT.clone().cross(perp)));
            setBone(L.shin, 'shin.' + L.s, delta(L.bSh, aS, aS.clone().cross(perp)));
            setBone(L.foot, 'foot.' + L.s, delta(L.bFt, V3(0, -Math.sin(beta), Math.cos(beta)), V3(1, 0, 0)));
        }
    }

    const poseLegs = crank => {
        lastCrank = crank;
        cranks.rotation.x = crank;
        rock = Math.sin(crank) * (0.012 + 0.03 * effort);
        poseAll(crank, rock);
    };
    // per-frame extras: effort-dependent hip rock (speed, cadence, power, grade, lean come from world.js)
    const update = (dt, st = {}) => {
        const e = clamp(((st.power || 0) - 150) / 350, 0, 1) * (st.running === false ? 0 : 1);
        effort += (e - effort) * (1 - Math.exp(-dt * 2));
    };
    // quality hook: the rider and bike stop casting shadows on Low
    let castShadows = true;
    function setShadow(on) { castShadows = on; rider.traverse(o => { if (o.isMesh) o.castShadow = on; }); }
    return { group: rider, bike, wheels, body, poseLegs, update, setShadow };
}
