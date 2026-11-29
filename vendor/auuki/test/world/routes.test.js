/** @jest-environment node */
// The route catalogue: every listed climb has a pack, and each pack matches the real road.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { parsePack, createRoute, isGzip } from '../../src/world/route.js';
import { ROUTE_LIST, DEFAULT_ROUTE, isRouteId, applyHandoffRoute } from '../../src/world/catalog.js';

const ROUTES_DIR = path.join(__dirname, '../../src/world/routes');
function load(id) {
    const file = fs.readFileSync(path.join(ROUTES_DIR, `${id}.pack`));
    const ab = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const buf = isGzip(ab(file)) ? zlib.gunzipSync(file) : file;   // v2 packs are gzip (inflatePack in the browser)
    const pack = parsePack(ab(buf));
    return { pack, route: createRoute(pack), bytes: file.byteLength };
}
function gain(route) {
    let g = 0;
    for (let i = 1; i < route.N; i++) if (route.Y[i] > route.Y[i - 1]) g += route.Y[i] - route.Y[i - 1];
    return g;
}
// steepest mean grade over any `win` metres, in percent
function maxGrade(route, win) {
    let m = 0;
    for (let s = 0; s + win <= route.L; s += 20) m = Math.max(m, (route.elevationAt(s + win) - route.elevationAt(s)) / win * 100);
    return m;
}
// share of land cover samples of class `c` within ±40 m of the road between distances a and b
function coverShare(pack, route, c, a, b) {
    const { near } = pack.meta, lc = pack.data.nearLC;
    let hit = 0, n = 0;
    for (let s = a; s < b; s += 20) {
        const x = route.sample(route.X, s), z = route.sample(route.Z, s);
        for (const [dx, dz] of [[-40, 0], [40, 0], [0, -40], [0, 40]]) {
            const i = Math.round((x + dx - near.x0) / near.sp), j = Math.round((z + dz - near.z0) / near.sp);
            if (i < 0 || j < 0 || i >= near.nx || j >= near.nz) continue;
            n++; if (lc[j * near.nx + i] === c) hit++;
        }
    }
    return hit / n;
}

describe('route catalogue', () => {
    test('every listed route has a pack under ~4 MB (download size) with its own id', () => {
        expect(ROUTE_LIST.map(r => r.id)).toContain(DEFAULT_ROUTE);
        for (const { id, name } of ROUTE_LIST) {
            const { pack, bytes } = load(id);
            expect(pack.meta.id).toBe(id);
            expect(pack.meta.name).toBe(name);
            expect(bytes).toBeLessThan(4.2 * 1048576);
        }
    });

    test('v2 packs decode to the same grids as the builder wrote (delta2d undone)', () => {
        const { pack } = load('stelvio');
        expect(pack.meta.version).toBe(2);
        expect(pack.meta.sections.nearH.filter).toBe('delta2d');
        const { near, height } = pack.meta, h = pack.data.nearH;
        expect(h.length).toBe(near.nx * near.nz);
        // decoded heights are real altitudes, and neighbours differ by a plausible slope
        let lo = Infinity, hi = -Infinity, jump = 0;
        for (let q = 1; q < h.length; q++) {
            const y = height.base + h[q] / height.scale; lo = Math.min(lo, y); hi = Math.max(hi, y);
            if (q % near.nx) jump = Math.max(jump, Math.abs(h[q] - h[q - 1]) / height.scale);
        }
        expect(lo).toBeGreaterThan(800);
        expect(hi).toBeLessThan(4000);
        expect(jump).toBeLessThan(near.sp * 10);   // cliffs exist; a bad decode jumps by hundreds of metres
    });

    test('centrelines are smooth: no kink tighter than a ~4 m radius between 2 m samples', () => {
        // builder smoothing (minRadiusM 8); hairpins whose mapped legs are ~9 m apart stay near 4.5 m
        for (const { id } of ROUTE_LIST) {
            const { route } = load(id);
            let kMax = 0;
            for (let i = 1; i < route.N - 1; i++) {
                const ax = route.X[i] - route.X[i - 1], az = route.Z[i] - route.Z[i - 1], bx = route.X[i + 1] - route.X[i], bz = route.Z[i + 1] - route.Z[i];
                const turn = Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz));
                kMax = Math.max(kMax, turn / ((Math.hypot(ax, az) + Math.hypot(bx, bz)) / 2));
            }
            expect(1 / kMax).toBeGreaterThan(4);
        }
    });

    test('each pack carries a horizon ring (~120 km, ≤ 300 KB extra) covering the far grid', () => {
        for (const { id } of ROUTE_LIST) {
            const { pack } = load(id);
            const { horizon: hz, far, height } = pack.meta;
            expect(hz).toBeDefined();
            expect((hz.nx - 1) * hz.sp).toBeGreaterThan(100000);
            expect(pack.data.horizonH.length).toBe(hz.nx * hz.nz);
            expect(hz.x0).toBeLessThan(far.x0); expect(hz.x0 + (hz.nx - 1) * hz.sp).toBeGreaterThan(far.x0 + (far.nx - 1) * far.sp);
            const gz = zlib.gzipSync(Buffer.from(pack.data.horizonH.buffer, pack.data.horizonH.byteOffset, pack.data.horizonH.byteLength)).length;
            expect(gz).toBeLessThan(300 * 1024 * 1.6);   // raw values; the pack stores them delta coded (~2× smaller)
            let hi = -Infinity; for (const q of pack.data.horizonH) hi = Math.max(hi, height.base + q / height.scale);
            // the Écrins and Grandes Rousses; the Ortler group; around the Ventoux, the Pre-Alps
            // (the high Alps are 100+ km away, beyond the ring and the haze)
            expect(hi).toBeGreaterThan(id === 'mont-ventoux' ? 1850 : 3500);
            expect(hi).toBeLessThan(4900);
        }
    });

    test('route ids are validated', () => {
        expect(isRouteId('stelvio')).toBe(true);
        expect(isRouteId('nope')).toBe(false);
        expect(isRouteId(undefined)).toBe(false);
    });

    test('a Calendar handoff sets the starting route once; old payloads change nothing', () => {
        const s = { route: 'alpe-dhuez' };
        const old = { version: 1, workoutId: '1', workoutName: 'W', zwo: '<workout_file/>', createdAt: '2026-11-29T08:00:00Z' };
        expect(applyHandoffRoute(s, JSON.stringify(old))).toBe(false);
        expect(applyHandoffRoute(s, JSON.stringify({ ...old, routeId: 'mont-ventoux' }))).toBe(true);
        expect(s.route).toBe('mont-ventoux');
        s.route = 'stelvio';
        expect(applyHandoffRoute(s, JSON.stringify({ ...old, routeId: 'mont-ventoux' }))).toBe(false);
        expect(s.route).toBe('stelvio');
    });
});

describe('Mont Ventoux from Bédoin', () => {
    const { pack, route } = load('mont-ventoux');
    const LC = pack.meta.landcover.classes;

    test('length, gain and average grade match the real climb', () => {
        expect(route.L).toBeGreaterThan(21000);
        expect(route.L).toBeLessThan(22200);
        expect(route.elevationAt(0)).toBeGreaterThan(280);
        expect(route.elevationAt(0)).toBeLessThan(340);
        expect(route.elevationAt(route.L)).toBeGreaterThan(1860);
        expect(route.elevationAt(route.L)).toBeLessThan(1915);
        expect(gain(route)).toBeGreaterThan(1520);
        expect(gain(route)).toBeLessThan(1680);
        const avg = (route.elevationAt(route.L) - route.elevationAt(0)) / route.L * 100;
        expect(avg).toBeGreaterThan(6.8);
        expect(avg).toBeLessThan(7.9);
    });

    test('the forest section is the steep part; nothing is implausibly steep', () => {
        // Saint-Estève to Chalet Reynard (~km 6–15) averages ~9 %, with ~10–12 % kilometres
        const forest = (route.elevationAt(15000) - route.elevationAt(6000)) / 90;
        expect(forest).toBeGreaterThan(8.2);
        expect(forest).toBeLessThan(10.5);
        expect(maxGrade(route, 1000)).toBeGreaterThan(10);
        expect(maxGrade(route, 1000)).toBeLessThan(12.5);
        for (let s = 0; s < route.L; s += 10) expect(Math.abs(route.grade(s))).toBeLessThan(0.16);
    });

    test('the top 6 km are bare limestone scree; the middle is forest', () => {
        expect(coverShare(pack, route, LC.rock, route.L - 5000, route.L)).toBeGreaterThan(0.6);
        expect(coverShare(pack, route, LC.forest, 7000, 14000)).toBeGreaterThan(0.6);
    });

    test('the top above Chalet Reynard is a steady climb, not a 0 % / 13 % staircase', () => {
        for (let s = 15500; s + 200 <= route.L - 300; s += 100) {
            const g = (route.elevationAt(s + 200) - route.elevationAt(s)) / 2;
            expect(g).toBeGreaterThan(3.5);
            expect(g).toBeLessThan(12.5);
        }
    });

    test('few hairpins (the Bédoin side is a forest climb, not a switchback ladder)', () => {
        expect(route.hairpins.length).toBeLessThanOrEqual(8);
    });
});

describe('Passo dello Stelvio from Prato', () => {
    const { pack, route } = load('stelvio');

    test('length, gain and average grade match the real climb', () => {
        expect(route.L).toBeGreaterThan(24000);
        expect(route.L).toBeLessThan(25600);
        expect(route.elevationAt(0)).toBeGreaterThan(880);
        expect(route.elevationAt(0)).toBeLessThan(950);
        expect(route.elevationAt(route.L)).toBeGreaterThan(2720);
        expect(route.elevationAt(route.L)).toBeLessThan(2770);
        expect(gain(route)).toBeGreaterThan(1750);
        expect(gain(route)).toBeLessThan(1950);
        const avg = (route.elevationAt(route.L) - route.elevationAt(0)) / route.L * 100;
        expect(avg).toBeGreaterThan(6.9);
        expect(avg).toBeLessThan(7.8);
        expect(maxGrade(route, 1000)).toBeLessThan(12.5);
        for (let s = 0; s < route.L; s += 10) expect(Math.abs(route.grade(s))).toBeLessThan(0.16);
    });

    test('48 numbered hairpins, densest in the upper half', () => {
        expect(route.hairpins.length).toBeGreaterThanOrEqual(44);
        expect(route.hairpins.length).toBeLessThanOrEqual(52);
        expect(route.hairpins[0] * route.STEP).toBeGreaterThan(5000);   // no village junctions in Prato
        const upper = route.hairpins.filter(i => i * route.STEP > route.L / 2).length;
        expect(upper).toBeGreaterThan(route.hairpins.length * 0.6);
    });

    test('the pass is above the treeline: no forest along the top 4 km', () => {
        expect(coverShare(pack, route, pack.meta.landcover.classes.forest, route.L - 4000, route.L)).toBeLessThan(0.05);
    });
});
