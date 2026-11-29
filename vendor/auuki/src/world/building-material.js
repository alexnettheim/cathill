// CATHILL World: the one building material. Seven CC0 PBR sets (assets/LICENSES.md) live in three
// 512 px texture arrays (albedo sRGB, normal, AO/roughness/metal), so every wall and roof in a
// chunk is a single draw call. Procedural windows, shutters and balconies are drawn in the
// fragment shader from the wall UVs (metres), with no extra geometry or draw calls.

import * as THREE from 'three';

const LAYERS = [   // order = material id in building-geometry.js MAT (FLAT reuses layer 0)
    ['plaster', new URL('./assets/textures/plaster/albedo.jpg', import.meta.url), new URL('./assets/textures/plaster/normal.jpg', import.meta.url), new URL('./assets/textures/plaster/arm.jpg', import.meta.url)],
    ['wood_siding', new URL('./assets/textures/wood_siding/albedo.jpg', import.meta.url), new URL('./assets/textures/wood_siding/normal.jpg', import.meta.url), new URL('./assets/textures/wood_siding/arm.jpg', import.meta.url)],
    ['stone_wall', new URL('./assets/textures/stone_wall/albedo.jpg', import.meta.url), new URL('./assets/textures/stone_wall/normal.jpg', import.meta.url), new URL('./assets/textures/stone_wall/arm.jpg', import.meta.url)],
    ['facade_apartment', new URL('./assets/textures/facade_apartment/albedo.jpg', import.meta.url), new URL('./assets/textures/facade_apartment/normal.jpg', import.meta.url), new URL('./assets/textures/facade_apartment/arm.jpg', import.meta.url)],
    ['roof_slate', new URL('./assets/textures/roof_slate/albedo.jpg', import.meta.url), new URL('./assets/textures/roof_slate/normal.jpg', import.meta.url), new URL('./assets/textures/roof_slate/arm.jpg', import.meta.url)],
    ['roof_metal', new URL('./assets/textures/roof_metal/albedo.jpg', import.meta.url), new URL('./assets/textures/roof_metal/normal.jpg', import.meta.url), new URL('./assets/textures/roof_metal/arm.jpg', import.meta.url)],
    ['roof_terracotta', new URL('./assets/textures/roof_terracotta/albedo.jpg', import.meta.url), new URL('./assets/textures/roof_terracotta/normal.jpg', import.meta.url), new URL('./assets/textures/roof_terracotta/arm.jpg', import.meta.url)],
];
const SIZE = 512, DEPTH = LAYERS.length;
// stand-in colours (sRGB) until the JPEGs are decoded
const FALLBACK = [[200, 196, 188], [120, 84, 56], [118, 112, 104], [90, 96, 110], [62, 64, 68], [120, 122, 124], [168, 90, 60]];

function arrayTexture(data, size, srgb) {
    const t = new THREE.DataArrayTexture(data, size, size, DEPTH);
    t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = size > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    t.generateMipmaps = size > 1;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
}

function placeholders() {
    const a = new Uint8Array(4 * DEPTH), n = new Uint8Array(4 * DEPTH), r = new Uint8Array(4 * DEPTH);
    for (let l = 0; l < DEPTH; l++) {
        a.set([...FALLBACK[l], 255], l * 4); n.set([128, 128, 255, 255], l * 4);
        r.set([255, l === 5 ? 120 : 225, l === 5 ? 160 : 0, 255], l * 4);
    }
    return [arrayTexture(a, 1, true), arrayTexture(n, 1, false), arrayTexture(r, 1, false)];
}

async function decode(url) {
    const blob = await (await fetch(url)).blob();
    const bmp = await createImageBitmap(blob, { resizeWidth: SIZE, resizeHeight: SIZE, resizeQuality: 'high', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(SIZE, SIZE) : Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE });
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0); bmp.close?.();
    const px = g.getImageData(0, 0, SIZE, SIZE).data, out = new Uint8Array(px.length), row = SIZE * 4;
    for (let y = 0; y < SIZE; y++) out.set(px.subarray(y * row, (y + 1) * row), (SIZE - 1 - y) * row);   // v up
    return out;
}

async function loadArrays(maxAniso) {
    const maps = [0, 1, 2].map(() => new Uint8Array(SIZE * SIZE * 4 * DEPTH));
    let plasterMean = 0.6;
    await Promise.all(LAYERS.flatMap((L, l) => [1, 2, 3].map(async m => {
        const px = await decode(L[m]);
        maps[m - 1].set(px, l * SIZE * SIZE * 4);
        if (l === 0 && m === 1) {   // mean linear albedo of the plaster, so tints give the final colour
            let s = 0; for (let k = 0; k < px.length; k += 64) s += ((px[k] + px[k + 1] + px[k + 2]) / 765) ** 2.2;
            plasterMean = s / (px.length / 64);
        }
    })));
    const tex = maps.map((d, k) => arrayTexture(d, SIZE, k === 0));
    for (const t of tex) t.anisotropy = maxAniso;
    return { tex, plasterMean };
}

const VERT_HEAD = `
attribute vec4 aBMat; attribute vec4 aBGeo; attribute vec3 aBTint;
varying vec2 vBUv; flat varying vec4 vBMat; flat varying vec4 vBGeo; flat varying vec3 vBTint;`;
const VERT_BODY = `
vBUv = uv; vBMat = aBMat; vBGeo = aBGeo; vBTint = aBTint;`;

const FRAG_HEAD = `
uniform highp sampler2DArray uBAlb; uniform highp sampler2DArray uBNrm; uniform highp sampler2DArray uBArm;
uniform float uBPlasterGain;
uniform float uBWinDist;
varying vec2 vBUv; flat varying vec4 vBMat; flat varying vec4 vBGeo; flat varying vec3 vBTint;
const float BTILE[8] = float[8](2.6, 2.2, 2.4, 18.0, 2.0, 2.4, 2.2, 3.0);
float bHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec3 bLin(vec3 c) { return c * c * (c * 0.305 + 0.683) + c * 0.012; }   // sRGB → linear (fast)
`;

// Replaces <map_fragment>: picks the layer, applies tint, draws windows. Leaves bTuv / bLayer /
// bFlat / bRough / bMetal for the later chunks.
const FRAG_MAP = `
float bm = floor(vBMat.x + 0.5);
float hAG = vBUv.y;
bool bWall = bm < 3.5;
if (bWall && hAG > vBGeo.x) bm = floor(vBMat.y + 0.5);              // upper floors (chalet wood)
if (bWall && bm < 0.5 && hAG < vBGeo.w) bm = 2.0;                    // stone plinth under plaster
int bi_ = int(bm);
float bLayer = bm > 6.5 ? 0.0 : bm;
vec2 bTuv = vBUv / BTILE[bi_];
if (bi_ == 3) bTuv = vec2(vBUv.x / 18.0, (vBUv.y - 0.55) / 17.4);    // 6 bays × 6 floors per tile
vec3 bAlb = texture(uBAlb, vec3(bTuv, bLayer)).rgb;
vec3 bArm = texture(uBArm, vec3(bTuv, bLayer)).rgb;
vec3 bTint = bLin(vBTint);
if (bi_ == 0 || bi_ == 7) bAlb *= uBPlasterGain;
vec3 bCol = bAlb * bTint * mix(1.0, bArm.r, 0.6);
float bRough = bArm.g, bMetal = bArm.b, bFlat = 0.0;
// Slate and corrugated metal photos are very dark (mean sRGB ~52 and ~88) and the scene has no
// environment map, so metal reflects nothing: lift both to a dark grey that still reads darker
// than the walls in full sun, and keep the metal mostly diffuse.
if (bi_ == 4) bCol *= 2.6;
if (bi_ == 5) { bCol = bAlb * sqrt(bTint) * 2.4 * mix(1.0, bArm.r, 0.6); bMetal = min(bMetal, 0.15); bRough = max(bRough, 0.45); }
float seed = vBMat.w;
int st = int(vBMat.z + 0.5);
if (bWall && st >= 1 && st <= 3 && bi_ != 3 && length(vViewPosition) < uBWinDist) {
    float bay = st == 3 ? 2.7 : (st == 2 ? 2.8 : 3.0);
    float fh = 2.9;
    float u = vBUv.x;
    float fl = floor(hAG / fh), cv = hAG - fl * fh;
    float bix = floor(u / bay), cu = u - (bix + 0.5) * bay;
    float ww = 1.1, sill = 0.9, wh = 1.35;
    if (st == 2) { ww = 1.2; sill = 0.8; wh = 1.3; }
    if (st == 3) { ww = 1.5; sill = 0.15; wh = 2.15; }
    float rnd = bHash(vec2(bix, fl) + seed * 0.1307);
    bool run = u > 0.0 && u < vBGeo.z;
    bool inRange = run && hAG > 0.3 && fl * fh + sill + wh < vBGeo.y;
    float fw = max(length(vec2(dFdx(u), dFdy(u))), length(vec2(dFdx(hAG), dFdy(hAG))));
    float detail = 1.0 - smoothstep(0.06, 0.32, fw);
    vec3 wallC = bCol, col = wallC;
    float glass = 0.0;
    // shutters: chalets always; town houses by seed; colour from seed
    bool shut = st == 2 || (st == 1 && seed > 70.0);
    float sh = fract(seed * 0.0731);
    vec3 shutC = st == 2 ? vec3(0.13, 0.065, 0.03) : (sh < 0.3 ? vec3(0.10, 0.20, 0.12) : sh < 0.55 ? vec3(0.22, 0.30, 0.34) : sh < 0.8 ? vec3(0.25, 0.13, 0.06) : vec3(0.55, 0.55, 0.52));
    vec3 frameC = st == 2 ? vec3(0.16, 0.09, 0.045) : vec3(0.80, 0.80, 0.78);
    if (inRange && (st == 3 || rnd > 0.07)) {
        float hx = abs(cu), vy = cv - sill;
        if (hx < ww * 0.5 && vy > 0.0 && vy < wh) {
            float fr = 0.075;
            bool isF = hx > ww * 0.5 - fr || vy < fr || vy > wh - fr || hx < 0.035 || (st != 3 && abs(vy - wh * 0.66) < 0.03);
            vec3 glassC = mix(vec3(0.018, 0.022, 0.028), vec3(0.075, 0.09, 0.11), smoothstep(0.0, wh, vy) * (0.6 + 0.4 * rnd));
            if (rnd > 0.82 && st != 3) glassC = mix(glassC, vec3(0.32, 0.29, 0.24), 0.35 * step(vy, wh * 0.66));   // curtains
            col = isF ? frameC : glassC; glass = isF ? 0.0 : 1.0;
        } else if (shut && hx < ww && vy > 0.0 && vy < wh) {
            float lv = fract(vy / 0.065);
            col = shutC * (0.72 + 0.28 * step(0.35, lv)) * (hx > ww - 0.04 ? 0.6 : 1.0);
        } else if (hx < ww * 0.5 + 0.1 && vy > -0.12 && vy < 0.0) {
            col = st == 2 ? frameC : vec3(0.62, 0.61, 0.58);                                   // sill
        } else if (hx < ww * 0.5 + 0.12 && vy > 0.0 && vy < wh + 0.1) {
            col = wallC * 0.72;                                                                 // reveal shadow
        }
    }
    // balconies: continuous slabs on apartment blocks, wooden railings on chalet upper floors
    if (run && fl >= 1.0 && fl * fh + 1.2 < vBGeo.y) {
        if (st == 3) {
            if (cv < 0.22) col = vec3(0.62, 0.61, 0.58) * (cv < 0.04 ? 0.5 : 1.0);
            else if (cv < 1.15) {
                float bar = step(0.75, fract(u / 0.14));
                vec3 railC = mix(vec3(0.06, 0.07, 0.08), vec3(0.20, 0.22, 0.24), bar);
                col = mix(col, railC, cv > 1.07 ? 1.0 : 0.82);
                glass = 0.0;
            }
        } else if (st == 2 && hAG > vBGeo.x - 0.2) {
            if (cv < 0.16) col = frameC * 0.8;
            else if (cv < 1.05) {
                float pl = fract(u / 0.16);
                col = vec3(0.20, 0.11, 0.05) * (pl < 0.18 ? 0.35 : (0.8 + 0.2 * step(0.5, pl))) * (cv > 0.95 ? 0.8 : 1.0);
                glass = 0.0;
            }
        }
    }
    col = mix(mix(wallC, vec3(0.05, 0.055, 0.06), st == 3 ? 0.35 : 0.18), col, detail);
    glass *= detail;
    bCol = col; bFlat = max(glass, step(0.001, distance(col, wallC)) * detail * 0.7);
    bRough = mix(bRough, 0.12, glass); bMetal = mix(bMetal, 0.0, glass);
}
diffuseColor.rgb = bCol * (0.92 + 0.16 * fract(seed * 0.618));
`;

export function createBuildingMaterial(renderer) {
    const [alb, nrm, arm] = placeholders();
    const uniforms = { uBAlb: { value: alb }, uBNrm: { value: nrm }, uBArm: { value: arm }, uBPlasterGain: { value: 1 / 0.55 }, uBWinDist: { value: 1e5 } };
    const dummy = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1); dummy.needsUpdate = true;
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1, normalMap: dummy });
    mat.onBeforeCompile = sh => {
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>' + VERT_HEAD)
            .replace('#include <begin_vertex>', '#include <begin_vertex>' + VERT_BODY);
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', '#include <common>' + FRAG_HEAD)
            .replace('#include <map_fragment>', FRAG_MAP)
            .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = bRough;')
            .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = bMetal;')
            .replace('#include <normal_fragment_maps>', `
vec3 mapN = texture(uBNrm, vec3(bTuv, bLayer)).xyz * 2.0 - 1.0;
mapN.xy *= 1.0 - bFlat;
normal = normalize(tbn * mapN);`);
    };
    mat.userData.uniforms = uniforms;   // quality hook (uBWinDist)
    // Low quality twin: same textures, tint and windows, but Lambert lighting and no normal map, so
    // no GGX specular and no derivative tangent frame per pixel (dense town centres stay cheap).
    // It shares the uniforms object, so the texture swap below reaches it too.
    const low = new THREE.MeshLambertMaterial({ color: 0xffffff });
    low.onBeforeCompile = sh => {
        Object.assign(sh.uniforms, uniforms);
        sh.vertexShader = sh.vertexShader
            .replace('#include <common>', '#include <common>' + VERT_HEAD)
            .replace('#include <begin_vertex>', '#include <begin_vertex>' + VERT_BODY);
        sh.fragmentShader = sh.fragmentShader
            .replace('#include <common>', '#include <common>' + FRAG_HEAD)
            .replace('#include <map_fragment>', FRAG_MAP);
    };
    low.customProgramCacheKey = () => 'cathill-building-low-v1';
    mat.userData.lowMaterial = low;
    mat.customProgramCacheKey = () => 'cathill-building-v1';
    const aniso = Math.min(8, renderer?.capabilities?.getMaxAnisotropy?.() || 1);
    loadArrays(aniso).then(({ tex, plasterMean }) => {
        uniforms.uBAlb.value = tex[0]; uniforms.uBNrm.value = tex[1]; uniforms.uBArm.value = tex[2];
        uniforms.uBPlasterGain.value = 1 / Math.max(0.1, plasterMean);
        for (const t of [alb, nrm, arm]) t.dispose();
    }).catch(e => console.warn('[world] building textures', e));
    return mat;
}
