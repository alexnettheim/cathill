// CATHILL World: the rider and bike, built from primitives. Legs are posed per frame by
// two-bone IK from the crank angle.

import * as THREE from 'three';
import { clamp } from './route.js';
import { srgb, V3 } from './util.js';

export function createRider() {
    const up = V3(0, 1, 0);
    const rider = new THREE.Group(), bike = new THREE.Group(); rider.add(bike); rider.rotation.order = 'YXZ';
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
    // frame key points: rear hub, bottom bracket, seat top, head top, head bottom, front hub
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
    // unit-height cylinder stretched and aimed from a to b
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
    return { group: rider, bike, wheels, body, poseLegs };
}
