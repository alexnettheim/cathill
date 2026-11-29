// CATHILL World: terrain. A coarse backdrop grid plus a detailed corridor split into LOD chunks,
// shaded by a landcover-splatting Lambert material.

import * as THREE from 'three';
import { clamp, lerp } from './route.js';
import { hash2 } from './util.js';

// ───────────────────────── textures ─────────────────────────
export function detailTexture() {    // tileable value noise at three frequencies (r, g, b)
    const N = 256, data = new Uint8Array(N * N * 4);
    const tile = (x, y, f) => {   // periodic value noise
        const xi = Math.floor(x), yi = Math.floor(y), u = x - xi, v = y - yi, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v);
        const h = (i, j) => hash2(((i % f) + f) % f, ((j % f) + f) % f + f * 31);
        return lerp(lerp(h(xi, yi), h(xi + 1, yi), a), lerp(h(xi, yi + 1), h(xi + 1, yi + 1), a), b);
    };
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const o = (y * N + x) * 4;
        const f = (fr, oct) => { let s = 0, w = 0, amp = 1; for (let k = 0; k < oct; k++) { s += tile(x / N * fr * 2 ** k, y / N * fr * 2 ** k, fr * 2 ** k) * amp; w += amp; amp *= 0.5; } return s / w; };
        data[o] = f(4, 4) * 255; data[o + 1] = f(8, 3) * 255; data[o + 2] = f(32, 2) * 255; data[o + 3] = 255;
    }
    const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true; t.needsUpdate = true;
    return t;
}

// Landcover classes → two RGBA weight textures (8 classes), softened so borders blend.
export function landcoverTextures(lc, nx, nz) {
    const a = new Uint8Array(nx * nz * 4), b = new Uint8Array(nx * nz * 4);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
        const w = new Float32Array(8);
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
            const c = lc[clamp(j + dj, 0, nz - 1) * nx + clamp(i + di, 0, nx - 1)];
            w[c] += (di || dj) ? 1 : 4;
        }
        const o = (j * nx + i) * 4;
        for (let k = 0; k < 4; k++) { a[o + k] = w[k] / 12 * 255; b[o + k] = w[k + 4] / 12 * 255; }
    }
    return [a, b].map(d => {
        const t = new THREE.DataTexture(d, nx, nz, THREE.RGBAFormat);
        t.magFilter = t.minFilter = THREE.LinearFilter; t.needsUpdate = true;
        return t;
    });
}

// ───────────────────────── terrain material ─────────────────────────
export function terrainMaterial(grid, lcTex, detail) {
    const m = new THREE.MeshLambertMaterial({ color: 0xffffff });
    m.onBeforeCompile = sh => {
        Object.assign(sh.uniforms, {
            uLc0: { value: lcTex[0] }, uLc1: { value: lcTex[1] }, uDetail: { value: detail },
            uGrid: { value: new THREE.Vector4(grid.x0, grid.z0, 1 / ((grid.nx - 1) * grid.sp), 1 / ((grid.nz - 1) * grid.sp)) },
            uTexel: { value: new THREE.Vector2(0.5 / grid.nx, 0.5 / grid.nz) },
        });
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNormal;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvWNormal = normalize(mat3(modelMatrix) * objectNormal);');
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', `#include <common>
varying vec3 vWPos; varying vec3 vWNormal;
uniform sampler2D uLc0; uniform sampler2D uLc1; uniform sampler2D uDetail; uniform vec4 uGrid; uniform vec2 uTexel;
vec3 srgbToLin(vec3 c) { return pow(c, vec3(2.2)); }`)
            .replace('vec4 diffuseColor = vec4( diffuse, opacity );', `
vec2 luv = clamp((vWPos.xz - uGrid.xy) * uGrid.zw, uTexel, 1.0 - uTexel);
vec4 la = texture2D(uLc0, luv);   // grass, forest, rock, water
vec4 lb = texture2D(uLc1, luv);   // urban, farm, snow, scrub
float n1 = texture2D(uDetail, vWPos.xz / 420.0).r;
float n2 = texture2D(uDetail, vWPos.xz / 61.0).g;
float n3 = texture2D(uDetail, vWPos.xz / 7.3).b;
float alt = vWPos.y;
vec3 grassLo = srgbToLin(vec3(0.42, 0.53, 0.24)), grassHi = srgbToLin(vec3(0.55, 0.58, 0.30));
vec3 alpine  = srgbToLin(vec3(0.55, 0.53, 0.36));
vec3 grass   = mix(mix(grassLo, grassHi, n1), alpine, smoothstep(1850.0, 2300.0, alt + (n2 - 0.5) * 160.0));
vec3 forest  = srgbToLin(vec3(0.20, 0.27, 0.15));
vec3 rock    = mix(srgbToLin(vec3(0.50, 0.48, 0.45)), srgbToLin(vec3(0.62, 0.59, 0.54)), n2);
vec3 water   = srgbToLin(vec3(0.24, 0.40, 0.50));
vec3 urban   = srgbToLin(vec3(0.56, 0.54, 0.50));
vec3 farm    = mix(srgbToLin(vec3(0.55, 0.60, 0.30)), srgbToLin(vec3(0.66, 0.62, 0.38)), n2);
vec3 snow    = srgbToLin(vec3(0.94, 0.96, 0.98));
vec3 scrub   = srgbToLin(vec3(0.36, 0.42, 0.22));
float wsum = dot(la, vec4(1.0)) + dot(lb, vec4(1.0));
vec3 col = (grass * la.r + forest * la.g + rock * la.b + water * la.a + urban * lb.r + farm * lb.g + snow * lb.b + scrub * lb.a) / max(wsum, 0.001);
float up = normalize(vWNormal).y;
float steep = (1.0 - smoothstep(0.52, 0.72, up + (n2 - 0.5) * 0.10)) * (1.0 - la.a);   // GLSL smoothstep needs edge0 < edge1
col = mix(col, rock * (0.85 + 0.3 * n3), steep);
col = mix(col, snow, smoothstep(2700.0 + n1 * 250.0, 2900.0 + n1 * 250.0, alt) * smoothstep(0.55, 0.8, up));
col *= 0.86 + 0.18 * n3 + 0.10 * (n2 - 0.5);
vec4 diffuseColor = vec4(col, opacity);`);
    };
    return m;
}

// Grid → geometry for a rectangular window [i0..i1]×[j0..j1] at a stride, with an edge skirt.
export function gridGeometry(G, i0, j0, i1, j1, stride, normalsFrom, cx, cz, skirt = 8) {
    const nx = Math.floor((i1 - i0) / stride) + 1, nz = Math.floor((j1 - j0) / stride) + 1;
    const pos = [], nor = [], idx = [];
    const vert = (i, j, drop) => {
        const x = G.x0 + i * G.sp, z = G.z0 + j * G.sp, y = G.h[j * G.nx + i] - drop;
        pos.push(x - cx, y, z - cz);
        const n = normalsFrom(i, j); nor.push(n[0], n[1], n[2]);
    };
    for (let b = 0; b < nz; b++) for (let a = 0; a < nx; a++) vert(Math.min(i0 + a * stride, i1), Math.min(j0 + b * stride, j1), 0);
    for (let b = 0; b < nz - 1; b++) for (let a = 0; a < nx - 1; a++) {
        const q = b * nx + a; idx.push(q, q + nx, q + 1, q + 1, q + nx, q + nx + 1);
    }
    if (skirt) {   // perimeter ring dropped below the surface hides LOD cracks
        const ring = [];
        for (let a = 0; a < nx; a++) ring.push([a, 0]);
        for (let b = 1; b < nz; b++) ring.push([nx - 1, b]);
        for (let a = nx - 2; a >= 0; a--) ring.push([a, nz - 1]);
        for (let b = nz - 2; b > 0; b--) ring.push([0, b]);
        const base = pos.length / 3;
        for (const [a, b] of ring) vert(Math.min(i0 + a * stride, i1), Math.min(j0 + b * stride, j1), skirt);
        for (let k = 0; k < ring.length; k++) {
            const k2 = (k + 1) % ring.length, t0 = ring[k][1] * nx + ring[k][0], t1 = ring[k2][1] * nx + ring[k2][0];
            idx.push(t0, base + k, t1, t1, base + k, base + k2);
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setIndex(idx);
    g.computeBoundingSphere();
    return g;
}

export function gridNormals(G) {
    return (i, j) => {
        const h = (a, b) => G.h[clamp(b, 0, G.nz - 1) * G.nx + clamp(a, 0, G.nx - 1)];
        const dx = (h(i + 1, j) - h(i - 1, j)) / (2 * G.sp), dz = (h(i, j + 1) - h(i, j - 1)) / (2 * G.sp);
        const l = Math.hypot(dx, 1, dz); return [-dx / l, 1 / l, -dz / l];
    };
}

// Adds the far backdrop and the near corridor (64-cell chunks, three LOD strides) to ctx.scene.
export function buildTerrain({ scene, pack, near, far }) {
    const detail = detailTexture();
    const farMat = terrainMaterial(far, landcoverTextures(pack.data.farLC, far.nx, far.nz), detail);
    const nearMat = terrainMaterial(near, landcoverTextures(pack.data.nearLC, near.nx, near.nz), detail);
    {   // far backdrop, sunk under the detailed corridor
        const fh = { ...far, h: Float32Array.from(far.h) };
        for (let j = 0; j < far.nz; j++) for (let i = 0; i < far.nx; i++) {
            if (near.contains(far.x0 + i * far.sp, far.z0 + j * far.sp, far.sp * 1.5)) fh.h[j * far.nx + i] -= 45;
        }
        const g = gridGeometry(fh, 0, 0, far.nx - 1, far.nz - 1, 1, gridNormals(far), 0, 0, 0);
        const m = new THREE.Mesh(g, farMat); m.receiveShadow = true; scene.add(m);
    }
    const CH = 64, nearNormals = gridNormals(near);
    const chunks = [];
    for (let j0 = 0; j0 < near.nz - 1; j0 += CH) for (let i0 = 0; i0 < near.nx - 1; i0 += CH) {
        const i1 = Math.min(i0 + CH, near.nx - 1), j1 = Math.min(j0 + CH, near.nz - 1);
        const cx = near.x0 + (i0 + i1) / 2 * near.sp, cz = near.z0 + (j0 + j1) / 2 * near.sp;
        const lod = new THREE.LOD(); lod.position.set(cx, 0, cz);
        [[1, 0], [2, 900], [4, 2400]].forEach(([stride, dist]) => {
            const m = new THREE.Mesh(gridGeometry(near, i0, j0, i1, j1, stride, nearNormals, cx, cz, 6), nearMat);
            m.receiveShadow = true; lod.addLevel(m, dist);
        });
        scene.add(lod); chunks.push({ lod, cx, cz });
    }
    return { chunks };
}
