// Builds vendor/auuki/src/world/assets/models/rider-human.glb from the CC0 MakeHuman base mesh.
//
// usage: NODE_PATH=<dir with meshoptimizer@0.22 installed>/node_modules \
//        node scripts/build-rider-mesh.js <makehuman-data package dir> [out.glb]
// The input is the npm package makehuman-data@0.0.2 (MakeHuman 1.x base mesh "hm08", default skeleton
// weights and targets as JSON / int16 binary). MakeHuman's assets (base mesh, targets, rigs) are CC0;
// see vendor/auuki/src/world/assets/LICENSES.md.
//
// What it does:
//   1. applies macro targets for a lean, athletic young man (MakeHuman's own interpolation weights);
//   2. keeps only the body (drops the helper geometry: tights, skirt, hair, eyes, teeth, joint cubes);
//   3. collapses the 163-bone default skeleton into the 25 bones rider.js poses (same names as the
//      Quaternius mannequin it replaces), with identity bind rotations;
//   4. bakes a `_KIT` attribute (x: arm coordinate, y: leg coordinate, see below) so the shader can
//      draw crisp kit panels, cuffs, grippers and socks without UVs or textures;
//   5. simplifies to ~10k triangles with meshoptimizer and writes a GLB (positions, normals, joints,
//      weights, _KIT), scaled to metres with a 0.83 m thigh + shin.
const fs = require('fs'), path = require('path');
const { MeshoptSimplifier } = require('meshoptimizer');

const pkg = process.argv[2], out = process.argv[3] || path.join(__dirname, '../vendor/auuki/src/world/assets/models/rider-human.glb');
const M = JSON.parse(fs.readFileSync(path.join(pkg, 'public/data/models/human_full_size.json'), 'utf8'));
const NV = M.vertices.length / 3, pos = Float64Array.from(M.vertices);

// ── 1. targets ──
const names = Object.keys(JSON.parse(fs.readFileSync(path.join(pkg, 'src/json/targets/target-list.json'), 'utf8')).targets).sort();
const bin = fs.openSync(path.join(pkg, 'public/data/targets/targets.bin'), 'r'), stride = NV * 3 * 2;
function applyTarget(name, w) {
    const i = names.indexOf('data/targets/' + name + '.target');
    if (i < 0) throw new Error('no target ' + name);
    const buf = Buffer.alloc(stride); fs.readSync(bin, buf, 0, stride, i * stride);
    const d = new Int16Array(buf.buffer, buf.byteOffset, NV * 3);
    for (let k = 0; k < NV * 3; k++) pos[k] += w * d[k] * 1e-3;
}
// gender 1 (male), age 25 (young), muscle 0.75, weight 0.35, ideal proportions, caucasian
const MU = { averagemuscle: 0.5, maxmuscle: 0.5 }, WE = { minweight: 0.3, averageweight: 0.7 };
applyTarget('macrodetails/caucasian-male-young', 1);
for (const [m, wm] of Object.entries(MU)) for (const [w, ww] of Object.entries(WE)) {
    applyTarget(`macrodetails/universal-male-young-${m}-${w}`, wm * ww);
    applyTarget(`macrodetails/proportions/male-young-${m}-${w}-idealproportions`, wm * ww);
}
// a little extra calf and thigh muscle, slimmer upper arms (a road cyclist)
for (const s of ['l', 'r']) {
    applyTarget(`armslegs/${s}-lowerleg-muscle-incr`, 0.5);
    applyTarget(`armslegs/${s}-upperleg-muscle-incr`, 0.3);
    applyTarget(`armslegs/${s}-upperarm-muscle-decr`, 0.3);
}

// ── joints from the (deformed) helper vertices ──
const JP = M.metadata.joint_pos_idxs;
const joint = n => { const ix = JP[n + '____head']; if (!ix) throw new Error('no joint ' + n); const p = [0, 0, 0]; for (const i of ix) for (let a = 0; a < 3; a++) p[a] += pos[i * 3 + a] / ix.length; return p; };

// ── 2. body faces ──
const F = M.faces, tris = [];
for (let i = 0; i < F.length;) {
    const t = F[i++], nv = t & 1 ? 4 : 3, v = F.slice(i, i + nv); i += nv;
    let mat = 0; if (t & 2) mat = F[i++];
    if (t & 4) i++; if (t & 8) i += nv; if (t & 16) i++; if (t & 32) i += nv; if (t & 64) i++; if (t & 128) i += nv;
    if (M.materials[mat].DbgName !== 'body') continue;
    tris.push(v[0], v[1], v[2]); if (nv === 4) tris.push(v[0], v[2], v[3]);
}

// ── 2b. shape fixes for a cyclist: fingers curled into a loose grip, toes smoothed into a shoe ──
const boneW = (v, re) => { let w = 0; for (let k = 0; k < 4; k++) { const b = M.bones[M.skinIndices[v * 4 + k]]; if (b && re.test(b.name.replace('____head', ''))) w += M.skinWeights[v * 4 + k]; } return w; };
const inBody = new Uint8Array(NV); for (const v of tris) inBody[v] = 1;
const nbr = Array.from({ length: NV }, () => new Set());
for (let i = 0; i < tris.length; i += 3) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) if (a !== b) nbr[tris[i + a]].add(tris[i + b]);
function smooth(sel, iters, lambda) {   // Laplacian smoothing of the selected vertices (weight per vertex 0..1)
    for (let it = 0; it < iters; it++) {
        const next = Float64Array.from(pos);
        for (let v = 0; v < NV; v++) {
            if (!sel[v] || !nbr[v].size) continue;
            const c = [0, 0, 0]; for (const u of nbr[v]) for (let a = 0; a < 3; a++) c[a] += pos[u * 3 + a] / nbr[v].size;
            for (let a = 0; a < 3; a++) next[v * 3 + a] = pos[v * 3 + a] + (c[a] - pos[v * 3 + a]) * lambda * sel[v];
        }
        pos.set(next);
    }
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], nrm = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };
const crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function rotAbout(p, o, k, th) {   // Rodrigues
    const v = sub(p, o), c = Math.cos(th), s = Math.sin(th), kv = crs(k, v), kd = dot(k, v);
    return [0, 1, 2].map(a => o[a] + v[a] * c + kv[a] * s + k[a] * kd * (1 - c));
}
const CURL = +(process.env.CURL ?? 1.35);
for (const s of ['L', 'R']) {
    const k2 = joint('finger2-1.' + s), k5 = joint('finger5-1.' + s), wr = joint('wrist.' + s);
    const K = [0, 1, 2].map(a => (k2[a] + k5[a]) / 2), axis = nrm(sub(k2, k5));
    const re = new RegExp(`^finger[2-5]-\\d\\.${s}$`), reT = new RegExp(`^finger1-[23]\\.${s}$`), sel = new Float64Array(NV);
    const th = new RegExp(`^finger1-1\\.${s}$`);
    const sgn = s === 'L' ? -1 : 1;   // towards the palm
    for (let v = 0; v < NV; v++) {
        if (!inBody[v]) continue;
        const wf = boneW(v, re); if (wf > 0.01) { pos.set(rotAbout([pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]], K, axis, sgn * CURL * wf), v * 3); sel[v] = Math.min(1, wf * 1.5); }
        if (boneW(v, reT) > 0.3 || boneW(v, th) > 0.3) sel[v] = 0.5;
    }
    smooth(sel, 3, 0.5);
}
{
    const sel = new Float64Array(NV);
    for (let v = 0; v < NV; v++) if (inBody[v]) { const w = boneW(v, /^toe/); if (w > 0.02) sel[v] = Math.min(1, w * 2); }
    smooth(sel, 25, 0.6);
}

// ── 3. skeleton ──
// [name, parent, joint the bone rotates about]
const BONES = [
    ['hips', null, 'spine05'], ['spine.001', 'hips', 'spine04'], ['spine.002', 'spine.001', 'spine02'], ['spine.003', 'spine.002', 'spine01'],
    ['neck', 'spine.003', 'neck01'], ['head', 'neck', 'head'],
];
for (const s of ['L', 'R']) BONES.push(
    ['shoulder.' + s, 'spine.003', 'clavicle.' + s], ['upper_arm.' + s, 'shoulder.' + s, 'upperarm01.' + s], ['forearm.' + s, 'upper_arm.' + s, 'lowerarm01.' + s],
    ['hand.' + s, 'forearm.' + s, 'wrist.' + s], ['f_middle.01.' + s, 'hand.' + s, 'finger3-1.' + s],
    ['thigh.' + s, 'hips', 'upperleg01.' + s], ['shin.' + s, 'thigh.' + s, 'lowerleg01.' + s], ['foot.' + s, 'shin.' + s, 'foot.' + s], ['toe.' + s, 'foot.' + s, 'toe3-1.' + s]);
const BI = Object.fromEntries(BONES.map((b, i) => [b[0], i]));
function mapBone(n) {
    n = n.replace('____head', ''); const s = /\.([LR])$/.exec(n)?.[1];
    if (/^(root|spine05|pelvis)/.test(n)) return 'hips';
    if (/^spine0[34]/.test(n)) return 'spine.001';
    if (/^spine02/.test(n)) return 'spine.002';
    if (/^(spine01|breast)/.test(n)) return 'spine.003';
    if (/^(clavicle|shoulder01)/.test(n)) return 'shoulder.' + s;
    if (/^upperarm/.test(n)) return 'upper_arm.' + s;
    if (/^lowerarm/.test(n)) return 'forearm.' + s;
    if (/^(wrist|metacarpal|finger)/.test(n)) return 'hand.' + s;
    if (/^upperleg/.test(n)) return 'thigh.' + s;
    if (/^lowerleg/.test(n)) return 'shin.' + s;
    if (/^foot/.test(n)) return 'foot.' + s;
    if (/^toe/.test(n)) return 'toe.' + s;
    if (/^neck/.test(n)) return 'neck';
    return 'head';
}
const boneMap = M.bones.map(b => BI[mapBone(b.name)]);
const jointPos = BONES.map(b => joint(b[2]));
if (jointPos[BI['upper_arm.L']][0] < 0) throw new Error('expected .L on +X');

// ── scale to metres: thigh + shin = 0.829 m (rider.js pedalling geometry) ──
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const legLen = dist(jointPos[BI['thigh.L']], jointPos[BI['shin.L']]) + dist(jointPos[BI['shin.L']], jointPos[BI['foot.L']]);
const SC = 0.829 / legLen;
for (let k = 0; k < NV * 3; k++) pos[k] *= SC;
for (const p of jointPos) for (let a = 0; a < 3; a++) p[a] *= SC;
const J = n => jointPos[BI[n]];

// ── 4. per-vertex skin and kit coordinates ──
const used = new Int32Array(NV).fill(-1); let nOut = 0;
for (const v of tris) if (used[v] < 0) used[v] = nOut++;
const P = new Float32Array(nOut * 3), JO = new Uint16Array(nOut * 4), WT = new Float32Array(nOut * 4), KIT = new Float32Array(nOut * 2);
// coordinate along a chain of joints: 0 at the first joint, 1 at the second, ...
function chainCoord(p, chain) {
    let best = 1e9, c = 0;
    for (let k = 0; k + 1 < chain.length; k++) {
        const a = chain[k], b = chain[k + 1], ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], L2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
        const t = Math.max(k ? 0 : -0.5, Math.min(k + 2 < chain.length ? 1 : 1.6, ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]) / L2));
        const d = dist(p, [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t]);
        if (d < best) { best = d; c = k + t; }
    }
    return c;
}
const toeTip = s => { let best = null; for (const v of tris) { const p = [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]]; if ((s === 'L') !== (p[0] > 0)) continue; if (!best || p[2] > best[2]) best = p; } return best; };
const tips = { L: toeTip('L'), R: toeTip('R') };
for (let v = 0; v < NV; v++) {
    const o = used[v]; if (o < 0) continue;
    const p = [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
    P.set(p, o * 3);
    // weights: sum by collapsed bone, keep the 4 largest
    const acc = new Map();
    for (let k = 0; k < 4; k++) { const w = M.skinWeights[v * 4 + k]; if (w > 0) { const b = boneMap[M.skinIndices[v * 4 + k]]; acc.set(b, (acc.get(b) || 0) + w); } }
    const top = [...acc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4), sum = top.reduce((s, e) => s + e[1], 0) || 1;
    if (!top.length) top.push([0, 1]);
    top.forEach(([b, w], k) => { JO[o * 4 + k] = b; WT[o * 4 + k] = w / sum; });
    // kit coordinates from the dominant bone family: arm 0 shoulder joint .. 1 elbow .. 2 wrist .. 3 fingertips;
    // leg 0 hip .. 1 knee .. 2 ankle .. 3 toes; −1 elsewhere
    const dom = BONES[top[0][0]][0], s = dom.slice(-1);
    let arm = -1, leg = -1;
    if (/^(upper_arm|forearm|hand|f_middle)/.test(dom)) arm = Math.max(0, chainCoord(p, [J('upper_arm.' + s), J('forearm.' + s), J('hand.' + s), J('f_middle.01.' + s)]));
    if (/^(thigh|shin|foot|toe)/.test(dom)) leg = Math.max(0, chainCoord(p, [J('thigh.' + s), J('shin.' + s), J('foot.' + s), tips[s]]));
    KIT[o * 2] = arm; KIT[o * 2 + 1] = leg;
}
let idx = Uint32Array.from(tris.map(v => used[v]));
const origTris = idx.length / 3;

// ── 5. simplify ──
(async () => {
    await MeshoptSimplifier.ready; MeshoptSimplifier.useExperimentalFeatures = true;
    const target = Math.round(+(process.env.TRIS || 10000)) * 3;
    // kit coordinates as attributes, so cuff/gripper/sock lines keep enough vertices
    const [simp, err] = MeshoptSimplifier.simplifyWithAttributes(idx, P, 3, KIT, 2, [0.6, 0.6], null, target, 0.02, []);
    idx = simp;
    // compact vertices
    const remap = new Int32Array(nOut).fill(-1); let n2 = 0;
    for (const v of idx) if (remap[v] < 0) remap[v] = n2++;
    const pick = (src, w, T) => { const d = new T(n2 * w); for (let v = 0; v < nOut; v++) if (remap[v] >= 0) for (let k = 0; k < w; k++) d[remap[v] * w + k] = src[v * w + k]; return d; };
    const P2 = pick(P, 3, Float32Array), J2 = pick(JO, 4, Uint16Array), W2 = pick(WT, 4, Float32Array), K2 = pick(KIT, 2, Float32Array);
    const I2 = Uint16Array.from(idx, v => remap[v]);
    if (n2 > 65535) throw new Error('too many vertices');
    // smooth normals
    const N2 = new Float32Array(n2 * 3);
    for (let t = 0; t < I2.length; t += 3) {
        const [a, b, c] = [I2[t], I2[t + 1], I2[t + 2]];
        const e1 = [0, 1, 2].map(k => P2[b * 3 + k] - P2[a * 3 + k]), e2 = [0, 1, 2].map(k => P2[c * 3 + k] - P2[a * 3 + k]);
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        for (const v of [a, b, c]) for (let k = 0; k < 3; k++) N2[v * 3 + k] += n[k];
    }
    for (let v = 0; v < n2; v++) { const l = Math.hypot(N2[v * 3], N2[v * 3 + 1], N2[v * 3 + 2]) || 1; for (let k = 0; k < 3; k++) N2[v * 3 + k] /= l; }
    console.log(`body: ${origTris} → ${I2.length / 3} triangles, ${n2} vertices (error ${err.toFixed(4)}), scale ${SC.toFixed(4)}, height ${(Math.max(...P2.filter((_, i) => i % 3 === 1)) - Math.min(...P2.filter((_, i) => i % 3 === 1))).toFixed(3)} m`);
    writeGlb(out, { P: P2, N: N2, J: J2, W: W2, K: K2, I: I2 });
})();

function writeGlb(file, g) {
    const chunks = [], views = [], accessors = []; let off = 0;
    const add = (arr, type, comp, target, minmax) => {
        const b = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength), pad = (4 - (b.length % 4)) % 4;
        views.push({ buffer: 0, byteOffset: off, byteLength: b.length, ...(target ? { target } : {}) });
        chunks.push(b, Buffer.alloc(pad)); off += b.length + pad;
        const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
        const acc = { bufferView: views.length - 1, componentType: comp, count: arr.length / n, type };
        if (minmax) { acc.min = [0, 1, 2].map(k => Math.min(...arr.filter((_, i) => i % 3 === k))); acc.max = [0, 1, 2].map(k => Math.max(...arr.filter((_, i) => i % 3 === k))); }
        accessors.push(acc); return accessors.length - 1;
    };
    const aP = add(g.P, 'VEC3', 5126, 34962, true), aN = add(g.N, 'VEC3', 5126, 34962), aJ = add(g.J, 'VEC4', 5123, 34962), aW = add(g.W, 'VEC4', 5126, 34962), aK = add(g.K, 'VEC2', 5126, 34962), aI = add(g.I, 'SCALAR', 5123, 34963);
    // inverse bind matrices: bones have identity rotation, so each is a translation by −joint
    const ibm = new Float32Array(BONES.length * 16);
    BONES.forEach((b, i) => { const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -jointPos[i][0], -jointPos[i][1], -jointPos[i][2], 1]; ibm.set(m, i * 16); });
    const aB = add(ibm, 'MAT4', 5126);
    const nodes = BONES.map((b, i) => {
        const p = jointPos[i], par = b[1] === null ? [0, 0, 0] : jointPos[BI[b[1]]];
        const children = BONES.map((c, j) => c[1] === b[0] ? j : -1).filter(j => j >= 0);
        return { name: 'DEF-' + b[0], translation: [p[0] - par[0], p[1] - par[1], p[2] - par[2]], ...(children.length ? { children } : {}) };
    });
    const meshNode = nodes.length, rootNode = nodes.length + 1;
    nodes.push({ name: 'Body', mesh: 0, skin: 0 });
    nodes.push({ name: 'Rider', children: [0, meshNode] });
    const gltf = {
        asset: { version: '2.0', generator: 'CATHILL build-rider-mesh.js', copyright: 'MakeHuman base mesh, targets and skeleton weights (CC0 1.0); derived by CATHILL' },
        scene: 0, scenes: [{ nodes: [rootNode] }], nodes,
        meshes: [{ name: 'Body', primitives: [{ attributes: { POSITION: aP, NORMAL: aN, JOINTS_0: aJ, WEIGHTS_0: aW, _KIT: aK }, indices: aI, material: 0 }] }],
        materials: [{ name: 'Body', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.6, 0.5, 1], metallicFactor: 0, roughnessFactor: 0.7 } }],
        skins: [{ joints: BONES.map((_, i) => i), inverseBindMatrices: aB, skeleton: 0 }],
        accessors, bufferViews: views, buffers: [{ byteLength: off }],
    };
    let js = Buffer.from(JSON.stringify(gltf)); js = Buffer.concat([js, Buffer.alloc((4 - js.length % 4) % 4, 0x20)]);
    const binb = Buffer.concat(chunks), head = Buffer.alloc(12);
    head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + js.length + 8 + binb.length, 8);
    const h1 = Buffer.alloc(8); h1.writeUInt32LE(js.length, 0); h1.writeUInt32LE(0x4e4f534a, 4);
    const h2 = Buffer.alloc(8); h2.writeUInt32LE(binb.length, 0); h2.writeUInt32LE(0x004e4942, 4);
    fs.writeFileSync(file, Buffer.concat([head, h1, js, h2, binb]));
    console.log('wrote', file, fs.statSync(file).size, 'bytes');
}
