// CATHILL World: side roads, paths and rivers from OpenStreetMap, draped on the terrain as ribbons.
// Roads share the climbed road's asphalt (with the same anti-repeat sampling), tracks and paths
// its gravel; one mesh per kind, so three draw calls in all.

import * as THREE from 'three';
import { srgb } from './util.js';
import { roadSurfaces, untile, surfaceQuality, ASPHALT_U0, ASPHALT_U1 } from './road.js';
import { WATER_GLSL, sharedDetailTexture } from './terrain.js';
import { WORLD_TIME } from './sky.js';

const SEG = 12;   // m, max spacing of draped vertices so the ribbon follows the ground between OSM nodes

export function buildRibbons({ scene, renderer, meta, near, groundAt, nearestRoad, qualityLevel, onQuality }) {
    const ribbons = (list, mat, lift, maxW, tile, seg = SEG, skipRoute = false) => {
        const p = [], uv = [], ix = [], rib = [];
        for (const r of list) {
            const src = r.p, w = Math.min(maxW, r.w) / 2; if (src.length < 4) continue;
            // densify
            const pts = [src[0], src[1]];
            for (let k = 2; k < src.length; k += 2) {
                const x0 = src[k - 2], z0 = src[k - 1], x1 = src[k], z1 = src[k + 1];
                const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / seg));
                for (let s = 1; s <= n; s++) pts.push(x0 + (x1 - x0) * s / n, z0 + (z1 - z0) * s / n);
            }
            // OSM often also maps the climbed road itself: drop the parts lying on it, which would
            // otherwise draw a second, darker strip over the road
            const runs = [];
            if (skipRoute && nearestRoad) {
                let run = [];
                for (let k = 0; k < pts.length; k += 2) {
                    if (nearestRoad(pts[k], pts[k + 1], 6).i >= 0) { if (run.length >= 4) runs.push(run); run = []; }
                    else run.push(pts[k], pts[k + 1]);
                }
                if (run.length >= 4) runs.push(run);
            } else runs.push(pts);
            for (const pts of runs) {
            const base = p.length / 3, n = pts.length / 2;
            let along = 0;
            for (let k = 0; k < n; k++) {
                const a = Math.max(0, k - 1) * 2, b = Math.min(n - 1, k + 1) * 2;
                let dx = pts[b] - pts[a], dz = pts[b + 1] - pts[a + 1]; const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
                const x = pts[k * 2], z = pts[k * 2 + 1];
                if (k) along += Math.hypot(x - pts[k * 2 - 2], z - pts[k * 2 - 1]);
                for (const sd of [-1, 1]) {
                    const px = x - dz * w * sd, pz = z + dx * w * sd;
                    // the higher of edge and centre ground keeps the strip out of the slope on side-hills
                    p.push(px, Math.max(groundAt(px, pz), groundAt(x, z) - w * 0.15) + lift, pz);
                    uv.push(ASPHALT_U0 + (ASPHALT_U1 - ASPHALT_U0) * (sd + 1) / 2, along / tile); rib.push((sd + 1) / 2);
                }
                if (k) { const q = base + (k - 1) * 2; ix.push(q, q + 1, q + 2, q + 1, q + 3, q + 2); }
            }
            }
        }
        if (!ix.length) return;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        g.setAttribute('aRib', new THREE.Float32BufferAttribute(rib, 1));
        g.setIndex(ix); g.computeVertexNormals();
        const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m);
    };
    // polygon offset keeps the ribbons above the terrain they were sampled from, without z-fighting
    const po = { polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3, side: THREE.DoubleSide };
    const { asphalt, gravel } = roadSurfaces(renderer);
    const roadMat = new THREE.MeshLambertMaterial({ map: asphalt.albedo, normalMap: asphalt.normal, normalScale: new THREE.Vector2(0.5, 0.5), color: srgb(0xe4e4e4), ...po });
    roadMat.onBeforeCompile = untile;
    const pathMat = new THREE.MeshLambertMaterial({ map: gravel.albedo, color: srgb(0xd8cdb4), ...po });
    pathMat.onBeforeCompile = untile;
    const inCorr = r => r.p.length >= 4 && near.contains(r.p[0], r.p[1]);
    ribbons((meta.roads || []).filter(r => inCorr(r) && !r.t && !['path', 'footway', 'steps', 'bridleway', 'track'].includes(r.k)), roadMat, 0.12, 9, 4, SEG, true);
    ribbons((meta.roads || []).filter(r => inCorr(r) && ['path', 'footway', 'track', 'bridleway'].includes(r.k)), pathMat, 0.1, 3, 3, SEG, true);
    // rivers: dark blue-green water with rippled sky sheen, sun glint and lighter foamy banks
    const waterMat = new THREE.MeshLambertMaterial({ color: srgb(0x1d4a52), ...po });
    waterMat.onBeforeCompile = sh => {
        sh.uniforms.uTime = WORLD_TIME; sh.uniforms.uDetail = { value: sharedDetailTexture() };
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float aRib;\nvarying float vRib;\nvarying vec3 vWPos;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRib = aRib;\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', '#include <common>\nvarying float vRib;\nvarying vec3 vWPos;\nuniform float uTime;\nuniform sampler2D uDetail;\n' + WATER_GLSL)
            .replace('vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;',
                `vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;
float bank = abs(vRib - 0.5) * 2.0;
outgoingLight = waterShade(outgoingLight, vWPos, uTime, uDetail, 1.0, smoothstep(0.72, 0.98, bank) * (1.0 - smoothstep(150.0, 600.0, length(vWPos - cameraPosition))));`);
    };
    ribbons((meta.rivers || []), waterMat, 0.35, 20, 4, 1e9);
    // quality: one asphalt sample and no normal map on Low; flat (no ripple lookups) river water
    const setQ = l => {
        surfaceQuality([roadMat, pathMat], l);
        const cheap = l === 'low';
        if (!!waterMat.defines?.WATER_CHEAP !== cheap) {
            waterMat.defines = cheap ? { WATER_CHEAP: '1' } : {}; waterMat.needsUpdate = true;
        }
    };
    setQ(qualityLevel); onQuality?.push(setQ);   // rivers: OSM nodes only, as before   // rivers: OSM nodes only, as before
}
