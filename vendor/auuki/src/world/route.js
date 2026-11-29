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

export function parsePack(buffer) {
    const view = new DataView(buffer);
    const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
    if (magic !== 'CHRT') throw new Error('Not a CATHILL route pack');
    const jsonLength = view.getUint32(4, true);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, jsonLength)));
    if (meta.format !== 'cathill-route' || meta.version !== 1) throw new Error(`Unsupported route pack v${meta.version}`);
    const base = 8 + Math.ceil(jsonLength / 4) * 4;
    const data = {};
    for (const [name, s] of Object.entries(meta.sections)) {
        data[name] = new TYPES[s.type](buffer, base + s.offset, s.length);
    }
    return { meta, data };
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
    const TX = new Float32Array(N), TZ = new Float32Array(N), K = new Float32Array(N);
    for (let i = 0; i < N; i++) {
        const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
        const dx = X[b] - X[a], dz = Z[b] - Z[a], l = Math.hypot(dx, dz) || 1;
        TX[i] = dx / l; TZ[i] = dz / l;
    }
    const heading = i => Math.atan2(TX[i], TZ[i]);
    const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
    for (let i = 0; i < N; i++) {
        const a = Math.max(0, i - 3), b = Math.min(N - 1, i + 3);
        K[i] = wrap(heading(b) - heading(a)) / (((b - a) * STEP) || 1); // signed curvature, 1/m
    }
    const sample = (arr, s) => {
        const f = clamp(s / STEP, 0, N - 1), i = Math.floor(f), t = f - i;
        return lerp(arr[i], arr[Math.min(N - 1, i + 1)], t);
    };
    // Grade (fraction) in the direction of travel along increasing s, over ±8 m.
    const grade = s => (sample(Y, Math.min(L, s + 8)) - sample(Y, Math.max(0, s - 8))) / (Math.min(L, s + 8) - Math.max(0, s - 8));

    // Hairpins: heading change > 120° within ±30 m on a climb or descent (not junction turns in a
    // flat valley); detections closer than 150 m are one hairpin.
    const hairpins = [];
    {
        const w = Math.round(30 / STEP);
        const steep = i => Math.abs(sample(Y, Math.min(L, i * STEP + 150)) - sample(Y, Math.max(0, i * STEP - 150))) / 300 > 0.04;
        let inRun = false, best = -1, bestV = 0, lastV = 0;
        for (let i = w; i < N - w; i++) {
            const d = Math.abs(wrap(heading(i + w) - heading(i - w)));
            if (d > 2.1 && steep(i)) { if (!inRun) { inRun = true; bestV = 0; } if (d > bestV) { bestV = d; best = i; } }
            else if (inRun) {
                inRun = false;
                const prev = hairpins[hairpins.length - 1];
                if (prev !== undefined && (best - prev) * STEP < 150) { if (bestV > lastV) hairpins[hairpins.length - 1] = best; }
                else hairpins.push(best);
                lastV = bestV;
            }
        }
    }

    const cosLat0 = Math.cos(meta.origin.lat * Math.PI / 180), k = Math.PI / 180;
    const toLonLat = (x, z) => [meta.origin.lon + x / (k * R_EARTH * cosLat0), meta.origin.lat - z / (k * R_EARTH)];

    return {
        meta, X, Z, Y, TX, TZ, K, STEP, N, L, hairpins, sample, grade, heading, toLonLat,
        elevationAt: s => sample(Y, s),
        // Map ridden distance onto the route: climb to the top, turn, descend, repeat.
        position(distance, startOffset = 0) {
            const d = Math.max(0, distance + startOffset), period = 2 * L;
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
