// CATHILL World: route pack parsing and route maths. Pure functions, no DOM, no Three.js.
//
// A route pack (built by scripts/build-route.js) is:
//   "CHRT" | u32 json length | json meta (space-padded to 4 bytes) | binary sections
// Coordinates are local metres around meta.origin: x = east, z = south, y = elevation.

const TYPES = { Float32Array, Uint16Array, Uint8Array, Int16Array };
const R_EARTH = 6378137;
const SEMICIRCLES = 2 ** 31 / 180;

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;

// Version 2 packs are the same layout, gzip-wrapped, with height grids stored as row deltas
// (section.filter "delta2d": each value minus its left neighbour, the first of a row minus the one
// above), which makes real terrain compress ~4×.
export const isGzip = buffer => { const b = new Uint8Array(buffer, 0, 2); return b[0] === 0x1f && b[1] === 0x8b; };

// Browser loader: un-gzips a version 2 pack (DecompressionStream), passes version 1 through.
export async function inflatePack(buffer) {
    if (!isGzip(buffer)) return buffer;
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
}

export function parsePack(buffer) {
    if (isGzip(buffer)) throw new Error('Route pack is compressed: inflatePack() it first');
    const view = new DataView(buffer);
    const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
    if (magic !== 'CHRT') throw new Error('Not a CATHILL route pack');
    const jsonLength = view.getUint32(4, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, jsonLength)));
    if (meta.format !== 'cathill-route' || (meta.version !== 1 && meta.version !== 2)) throw new Error(`Unsupported route pack v${meta.version}`);
    const base = 8 + Math.ceil(jsonLength / 4) * 4;
    const data = {};
    for (const [name, s] of Object.entries(meta.sections)) {
        const arr = new TYPES[s.type](buffer, base + s.offset, s.length);
        data[name] = s.filter === 'delta2d' ? undelta2d(arr, s.nx) : arr;
    }
    return { meta, data };
}

function undelta2d(src, nx) {
    const out = new Uint16Array(src.length);
    for (let q = 0; q < src.length; q++) out[q] = (src[q] + (q % nx ? out[q - 1] : q >= nx ? out[q - nx] : 0)) & 0xffff;
    return out;
}

// Decoded heightfield with bilinear sampling.
export function heightGrid(grid, q16, height) {
    const h = new Float32Array(q16.length);
    for (let i = 0; i < q16.length; i++) h[i] = height.base + q16[i] / height.scale;
    const { x0, z0, sp, nx, nz } = grid;
    const x1 = x0 + (nx - 1) * sp, z1 = z0 + (nz - 1) * sp;
    return {
        ...grid, h, x1, z1,
        contains: (x, z, inset = 0) => x > x0 + inset && z > z0 + inset && x < x1 - inset && z < z1 - inset,
        at(x, z) {
            const fx = clamp((x - x0) / sp, 0, nx - 1.0001), fz = clamp((z - z0) / sp, 0, nz - 1.0001);
            const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, a = j * nx + i;
            return lerp(lerp(h[a], h[a + 1], u), lerp(h[a + nx], h[a + nx + 1], u), v);
        },
    };
}

export function createRoute(pack) {
    const { meta, data } = pack;
    const X = data.routeX, Z = data.routeZ, Y = data.routeY;
    const STEP = meta.route.step, N = meta.route.n, L = meta.route.length;
    // A loop (meta.route.loop) is a closed circuit: sample N-1 runs on to sample 0 one STEP later,
    // so L = N × STEP, every index wraps, and ridden distance goes round and round.
    const LOOP = !!meta.route.loop;
    const at = i => LOOP ? ((i % N) + N) % N : clamp(i, 0, N - 1);
    const TX = new Float32Array(N), TZ = new Float32Array(N), K = new Float32Array(N);
    for (let i = 0; i < N; i++) {
        const a = at(i - 1), b = at(i + 1);
        const dx = X[b] - X[a], dz = Z[b] - Z[a], l = Math.hypot(dx, dz) || 1;
        TX[i] = dx / l; TZ[i] = dz / l;
    }
    const heading = i => Math.atan2(TX[i], TZ[i]);
    const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
    for (let i = 0; i < N; i++) {
        const a = LOOP ? i - 3 : Math.max(0, i - 3), b = LOOP ? i + 3 : Math.min(N - 1, i + 3);
        K[i] = wrap(heading(at(b)) - heading(at(a))) / (((b - a) * STEP) || 1); // signed curvature, 1/m
    }
    const sample = LOOP
        ? (arr, s) => { const f = (((s / STEP) % N) + N) % N, i = Math.floor(f), t = f - i; return lerp(arr[i % N], arr[(i + 1) % N], t); }
        : (arr, s) => { const f = clamp(s / STEP, 0, N - 1), i = Math.floor(f), t = f - i; return lerp(arr[i], arr[Math.min(N - 1, i + 1)], t); };
    // Grade (fraction) in the direction of travel along increasing s, over ±8 m.
    const grade = LOOP
        ? s => (sample(Y, s + 8) - sample(Y, s - 8)) / 16
        : s => (sample(Y, Math.min(L, s + 8)) - sample(Y, Math.max(0, s - 8))) / (Math.min(L, s + 8) - Math.max(0, s - 8));

    // Hairpins: a signed turn of more than ~132° within ±60 m on a climb or descent (not junction
    // turns in a flat valley), and not before meta.route.hairpinFrom metres (a pack may set it to
    // skip village junctions before the climb). Turning is summed (unwrapped), so a turn past 180° still counts and
    // its direction is stable. Same-direction detections closer than 150 m are one hairpin; opposite
    // ones are separate, because stacked switchbacks (the Stelvio's top) alternate left and right.
    const hairpins = [];
    {
        const w = Math.round(60 / STEP), TURN = 2.3, from = Math.round((meta.route.hairpinFrom || 0) / STEP);
        const steep = i => Math.abs(sample(Y, Math.min(L, i * STEP + 150)) - sample(Y, Math.max(0, i * STEP - 150))) / 300 > 0.04;
        const H = new Float64Array(N);
        for (let i = 1; i < N; i++) H[i] = H[i - 1] + wrap(heading(i) - heading(i - 1));
        const sign = [], value = [];
        let run = 0, best = -1, bestV = 0;
        const close = () => {
            const k = hairpins.length - 1;
            if (k >= 0 && sign[k] === run && (best - hairpins[k]) * STEP < 150) { if (bestV > value[k]) { hairpins[k] = best; value[k] = bestV; } }
            else { hairpins.push(best); sign.push(run); value.push(bestV); }
            run = 0;
        };
        for (let i = Math.max(w, from); i < N - w; i++) {
            const t = H[i + w] - H[i - w], s = Math.sign(t), a = Math.abs(t);
            const on = a > TURN && steep(i);
            if (run && (!on || s !== run)) close();
            if (on) { if (!run) { run = s; bestV = 0; } if (a > bestV) { bestV = a; best = i; } }
        }
        if (run) close();
    }

    const cosLat0 = Math.cos(meta.origin.lat * Math.PI / 180), k = Math.PI / 180;
    const toLonLat = (x, z) => [meta.origin.lon + x / (k * R_EARTH * cosLat0), meta.origin.lat - z / (k * R_EARTH)];

    return {
        meta, X, Z, Y, TX, TZ, K, STEP, N, L, hairpins, sample, grade, heading, toLonLat, loop: LOOP,
        elevationAt: s => sample(Y, s),
        // Map ridden distance onto the route: climb to the top, turn, descend, repeat. A loop just
        // goes round: s wraps modulo L, always forwards, and lap counts completed circuits.
        position(distance, startOffset = 0) {
            const d = Math.max(0, distance + startOffset);
            if (LOOP) return { s: d % L, dir: 1, lap: Math.floor(d / L) };
            const period = 2 * L;
            const u = d % period, lap = Math.floor(d / period);
            return u <= L ? { s: u, dir: 1, lap } : { s: period - u, dir: -1, lap };
        },
        // Signed grade in percent as felt by the rider at ridden distance d.
        gradeAtDistance(distance, startOffset = 0) {
            const p = this.position(distance, startOffset);
            return grade(p.s) * p.dir * 100;
        },
        semicirclesAt(s) {
            const [lon, lat] = toLonLat(sample(X, s), sample(Z, s));
            return { position_lat: Math.round(lat * SEMICIRCLES), position_long: Math.round(lon * SEMICIRCLES) };
        },
    };
}
