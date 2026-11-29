// CATHILL World: the climbed road and its furniture (shoulders, skirts, guard rails, delineator
// posts, kilometre stones, hairpin panels, start/finish arches).

import * as THREE from 'three';
import { clamp } from './route.js';
import { ROAD_HALF, rng, srgb, canvasTexture } from './util.js';

export function buildRoad({ scene, renderer, route, meta, groundAt }) {
    const { X, Z, Y, TX, TZ, K, STEP, N, L } = route;

    // ── road ribbon, gravel shoulders and skirts ──
    const roadTex = canvasTexture(128, 1024, (g, w, h) => {
        g.fillStyle = '#4b4d50'; g.fillRect(0, 0, w, h);
        const r = rng(3);
        for (let i = 0; i < 9000; i++) { const v = 56 + r() * 40 | 0; g.fillStyle = `rgb(${v},${v},${v + 3})`; g.fillRect(r() * w, r() * h, 1.6, 1.6); }
        g.fillStyle = 'rgba(0,0,0,0.12)'; g.fillRect(w * 0.18, 0, w * 0.12, h); g.fillRect(w * 0.70, 0, w * 0.12, h);  // tyre tracks
        g.fillStyle = '#ecebe4'; g.fillRect(5, 0, 5, h); g.fillRect(w - 10, 0, 5, h);
        g.fillRect(w / 2 - 2.5, 0, 5, h * 0.45);
    }, { repeat: true });
    roadTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    {
        const pos = [], uv = [], idx = [], sPos = [], sIdx = [], skirt = [], kIdx = [];
        for (let i = 0; i < N; i++) {
            const rx = -TZ[i], rz = TX[i], y = Y[i] + 0.06;
            pos.push(X[i] - rx * ROAD_HALF, y, Z[i] - rz * ROAD_HALF, X[i] + rx * ROAD_HALF, y, Z[i] + rz * ROAD_HALF);
            uv.push(0, i * STEP / 16, 1, i * STEP / 16);
            for (const sd of [-1, 1]) {   // gravel shoulder, then a skirt down to the ground
                const ex = X[i] + rx * ROAD_HALF * sd, ez = Z[i] + rz * ROAD_HALF * sd;
                sPos.push(ex, y - 0.01, ez, ex + rx * sd * 0.9, y - 0.12, ez + rz * sd * 0.9);
                skirt.push(ex + rx * sd * 0.9, y - 0.12, ez + rz * sd * 0.9, ex + rx * sd * 1.6, y - 4, ez + rz * sd * 1.6);
            }
            if (i) {
                const a = (i - 1) * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
                const b = (i - 1) * 4;
                for (const arr of [sIdx, kIdx]) arr.push(b, b + 4, b + 1, b + 1, b + 4, b + 5, b + 2, b + 3, b + 6, b + 3, b + 7, b + 6);
            }
        }
        const mk = (p, ix, mat, uvs) => {
            const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
            if (uvs) g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
            g.setIndex(ix); g.computeVertexNormals();
            const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m); return m;
        };
        mk(pos, idx, new THREE.MeshLambertMaterial({ map: roadTex, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }), uv);
        mk(sPos, sIdx, new THREE.MeshLambertMaterial({ color: srgb(0x8c8679), side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
        mk(skirt, kIdx, new THREE.MeshLambertMaterial({ color: srgb(0x77705f), side: THREE.DoubleSide }));
    }

    // ── roadside furniture: guard rails where the ground falls away, posts, km markers, hairpin signs ──
    const m4 = new THREE.Matrix4();
    const railSegs = [], railPosts = [], bornes = [];
    const hairpinNear = new Uint8Array(N);
    for (const h of route.hairpins) for (let k = -14; k <= 14; k++) hairpinNear[clamp(h + k, 0, N - 1)] = 1;
    for (const sd of [-1, 1]) {
        let run = null;
        for (let i = 0; i < N; i += 2) {
            const rx = -TZ[i] * sd, rz = TX[i] * sd, off = ROAD_HALF + 1.1;
            const drop = Y[i] - groundAt(X[i] + rx * (off + 4), Z[i] + rz * (off + 4));
            const outside = hairpinNear[i] && Math.sign(K[i]) === -sd;
            const need = drop > 2.5 || outside;
            if (need) { if (!run) run = []; run.push(i); } else if (run) { if (run.length > 3) railSegs.push({ sd, idx: run }); run = null; }
        }
        if (run && run.length > 3) railSegs.push({ sd, idx: run });
    }
    const railP = [], railI = [];
    for (const seg of railSegs) {
        const base0 = railP.length / 3;
        seg.idx.forEach((i, k) => {
            const rx = -TZ[i] * seg.sd, rz = TX[i] * seg.sd, off = ROAD_HALF + 1.0, x = X[i] + rx * off, z = Z[i] + rz * off, y = Y[i];
            railP.push(x, y + 0.48, z, x, y + 0.80, z);
            if (k) { const a = base0 + (k - 1) * 2; railI.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
            if (k % 2 === 0) railPosts.push([x, y, z]);
        });
    }
    if (railP.length) {
        const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(railP, 3)); g.setIndex(railI); g.computeVertexNormals();
        const rail = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: srgb(0xb9bec4), metalness: 0.7, roughness: 0.35, side: THREE.DoubleSide }));
        rail.castShadow = true; rail.receiveShadow = true; scene.add(rail);
        const pg = new THREE.BoxGeometry(0.1, 0.8, 0.1); pg.translate(0, 0.4, 0);
        const pm = new THREE.InstancedMesh(pg, new THREE.MeshLambertMaterial({ color: srgb(0x8f959b) }), railPosts.length);
        railPosts.forEach((p, k) => { m4.makeTranslation(p[0], p[1], p[2]); pm.setMatrixAt(k, m4); });
        scene.add(pm);
    }
    for (let s = 25; s < L; s += 50) {   // white delineator posts with a red band, alternating sides
        const i = Math.round(s / STEP), sd = (Math.round(s / 50) % 2) ? 1 : -1;
        bornes.push([X[i] - TZ[i] * (ROAD_HALF + 1.3) * sd, Y[i], Z[i] + TX[i] * (ROAD_HALF + 1.3) * sd]);
    }
    const bg = new THREE.BoxGeometry(0.16, 1.0, 0.16); bg.translate(0, 0.5, 0);
    const bm = new THREE.InstancedMesh(bg, new THREE.MeshLambertMaterial({ color: srgb(0xf2f2f2) }), bornes.length);
    const cap = new THREE.InstancedMesh(new THREE.BoxGeometry(0.17, 0.18, 0.17), new THREE.MeshLambertMaterial({ color: srgb(0xd8262c) }), bornes.length);
    bornes.forEach((p, k) => { m4.makeTranslation(p[0], p[1] + 0.02, p[2]); bm.setMatrixAt(k, m4); m4.makeTranslation(p[0], p[1] + 0.86, p[2]); cap.setMatrixAt(k, m4); });
    scene.add(bm, cap);

    // kilometre stones: distance to the summit and the average grade of the next km
    for (let s = 1000; s < L - 300; s += 1000) {
        const i = Math.round(s / STEP), sd = 1;
        const toTop = (L - s) / 1000, g = (route.elevationAt(Math.min(L, s + 1000)) - route.elevationAt(s)) / Math.min(1000, L - s) * 100;
        const tex = canvasTexture(128, 192, (c, w, h) => {
            c.fillStyle = '#f4f2ec'; c.fillRect(0, 0, w, h);
            c.fillStyle = '#f2c230'; c.fillRect(0, 0, w, 56);
            c.fillStyle = '#1b2430'; c.textAlign = 'center'; c.textBaseline = 'middle';
            c.font = 'bold 30px Roboto, sans-serif'; c.fillText(meta.finish?.name ? 'SOMMET' : 'TOP', w / 2, 30);
            c.font = 'bold 54px Roboto, sans-serif'; c.fillText(toTop.toFixed(0), w / 2, 96);
            c.font = 'bold 22px Roboto, sans-serif'; c.fillText('km', w / 2, 132);
            c.font = 'bold 24px Roboto, sans-serif'; c.fillText(`${g.toFixed(1)} %`, w / 2, 168);
        });
        const stone = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.95, 0.22), [
            new THREE.MeshLambertMaterial({ color: 0xf4f2ec }), new THREE.MeshLambertMaterial({ color: 0xf4f2ec }),
            new THREE.MeshLambertMaterial({ color: 0xf2c230 }), new THREE.MeshLambertMaterial({ color: 0xf4f2ec }),
            new THREE.MeshLambertMaterial({ map: tex }), new THREE.MeshLambertMaterial({ map: tex }),
        ]);
        stone.position.set(X[i] - TZ[i] * (ROAD_HALF + 1.4) * sd, Y[i] + 0.47, Z[i] + TX[i] * (ROAD_HALF + 1.4) * sd);
        stone.rotation.y = route.heading(i) + Math.PI / 2; stone.castShadow = true; scene.add(stone);
    }

    // hairpin panels, numbered down to 1 at the top like the real climb, with altitude
    route.hairpins.forEach((hi, k) => {
        const num = route.hairpins.length - k, sd = K[hi] > 0 ? -1 : 1, q = clamp(hi - 10, 0, N - 1);
        const tex = canvasTexture(192, 128, (c, w, h) => {
            c.fillStyle = '#fff'; c.fillRect(0, 0, w, h); c.strokeStyle = '#c8102e'; c.lineWidth = 10; c.strokeRect(5, 5, w - 10, h - 10);
            c.fillStyle = '#13284b'; c.textAlign = 'center'; c.textBaseline = 'middle';
            c.font = 'bold 62px Roboto, sans-serif'; c.fillText(String(num), w / 2, 54);
            c.font = 'bold 22px Roboto, sans-serif'; c.fillText(`${Math.round(Y[hi])} m`, w / 2, 102);
        });
        const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.0), new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }));
        const x = X[q] - TZ[q] * (ROAD_HALF + 2.0) * sd, z = Z[q] + TX[q] * (ROAD_HALF + 2.0) * sd;
        sign.position.set(x, Y[q] + 2.1, z); sign.rotation.y = route.heading(q) + Math.PI; scene.add(sign);
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 2.2, 6), new THREE.MeshLambertMaterial({ color: 0x8a8f94 }));
        pole.position.set(x, Y[q] + 1.1, z); scene.add(pole);
    });

    // start and finish banners
    for (const [s, label] of [[12, meta.route.start?.name || 'Start'], [L - 6, meta.route.finish?.name || 'Finish']]) {
        const i = clamp(Math.round(s / STEP), 0, N - 1), w = ROAD_HALF * 2 + 2.4;
        const tex = canvasTexture(512, 64, (c, cw, chh) => {
            c.fillStyle = '#ff6a2b'; c.fillRect(0, 0, cw, chh); c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle';
            c.font = 'bold 40px Roboto, sans-serif'; c.fillText(label.toUpperCase(), cw / 2, chh / 2 + 2);
        });
        const arch = new THREE.Group();
        const banner = new THREE.Mesh(new THREE.PlaneGeometry(w, 1.0), new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }));
        banner.position.y = 4.6; arch.add(banner);
        for (const sd of [-1, 1]) { const p = new THREE.Mesh(new THREE.BoxGeometry(0.3, 5.1, 0.3), new THREE.MeshLambertMaterial({ color: 0x20262e })); p.position.set(sd * w / 2, 2.55, 0); p.castShadow = true; arch.add(p); }
        arch.position.set(X[i], Y[i], Z[i]); arch.rotation.y = route.heading(i) + Math.PI; scene.add(arch);
    }
}
