/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { parsePack, createRoute, heightGrid } from '../../src/world/route.js';
import { createBridge } from '../../src/world/bridge.js';

// Jest 27's node environment lacks CustomEvent; browsers have it.
if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class extends Event { constructor(type, init = {}) { super(type); this.detail = init.detail; } };
}

const packFile = path.join(__dirname, '../../src/world/routes/alpe-dhuez.pack');
const file = fs.readFileSync(packFile);
const buf = file[0] === 0x1f && file[1] === 0x8b ? zlib.gunzipSync(file) : file;   // v2 packs are gzip
const pack = parsePack(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const route = createRoute(pack);

function fakeAuuki() {
    const win = new EventTarget();
    const sent = [];
    const db = { watchStatus: 'stopped', distance: 0, speedVirtual: 0, power: 0, sources: { virtualState: 'power' }, workout: null, intervalIndex: 0, stepIndex: 0, lapTime: 0, slopeTarget: 0, mode: 'erg' };
    // like Auuki's db.js: these UI events update the state synchronously
    win.addEventListener('ui:slope-target-set', e => { sent.push(['grade', e.detail.data]); db.slopeTarget = e.detail.data; });
    win.addEventListener('ui:mode-set', e => { sent.push(['mode', e.detail.data]); db.mode = e.detail.data; });
    win.addEventListener('ui:sim-difficulty-set', e => { sent.push(['difficulty', e.detail.data]); db.simDifficulty = e.detail.data; });
    win.addEventListener('course:position', e => sent.push(['gps', e.detail.data]));
    const emit = (patch = {}) => { Object.assign(db, patch); win.dispatchEvent(new CustomEvent('db:distance', { detail: { data: db } })); };
    return { win, db, emit, sent };
}

describe('route pack', () => {
    test('Alpe d\'Huez profile matches the real climb', () => {
        expect(route.L).toBeGreaterThan(13800);
        expect(route.L).toBeLessThan(14400);
        expect(route.elevationAt(0)).toBeGreaterThan(700);
        expect(route.elevationAt(0)).toBeLessThan(740);
        expect(route.elevationAt(route.L)).toBeGreaterThan(1760);
        expect(route.elevationAt(route.L)).toBeLessThan(1800);
        const avg = (route.elevationAt(route.L) - route.elevationAt(0)) / route.L * 100;
        expect(avg).toBeGreaterThan(7);
        expect(avg).toBeLessThan(8.2);
        expect(route.hairpins.length).toBeGreaterThanOrEqual(19);
        expect(route.hairpins.length).toBeLessThanOrEqual(23);
    });

    test('grades stay within a plausible road range', () => {
        let max = 0;
        for (let s = 0; s < route.L; s += 10) max = Math.max(max, Math.abs(route.grade(s)));
        expect(max).toBeLessThan(0.16);
    });

    test('terrain grid agrees with the road surface', () => {
        const near = heightGrid(pack.meta.near, pack.data.nearH, pack.meta.height);
        for (let s = 100; s < route.L - 100; s += 500) {
            const x = route.sample(route.X, s), z = route.sample(route.Z, s);
            expect(Math.abs(near.at(x, z) - route.elevationAt(s))).toBeLessThan(1.5);
        }
    });

    test('distance maps onto climb, turn and descent', () => {
        expect(route.position(1000)).toEqual({ s: 1000, dir: 1, lap: 0 });
        const down = route.position(route.L + 500);
        expect(down.dir).toBe(-1);
        expect(down.s).toBeCloseTo(route.L - 500, 3);
        expect(route.position(2 * route.L + 10).dir).toBe(1);
        expect(route.gradeAtDistance(route.L + 500)).toBeLessThan(0);
    });
});

describe('Auuki bridge', () => {
    test('rider position follows Auuki distance, not its own physics', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => t });
        a.emit({ watchStatus: 'started', distance: 0, speedVirtual: 5 });
        for (let i = 1; i <= 60 * 20; i++) {           // 20 s at 60 fps, Auuki updating at 4 Hz
            t = i * 1000 / 60;
            if (i % 15 === 0) a.emit({ distance: 5 * t / 1000 });
            bridge.frame();
        }
        const f = bridge.frame();
        expect(f.recordedDistance).toBeCloseTo(100, 0);
        expect(Math.abs(f.distance - 100)).toBeLessThan(1.5);
        expect(f.s).toBeCloseTo(f.distance, 6);
        bridge.destroy();
    });

    test('display never runs backwards while riding and freezes when paused', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => t });
        a.emit({ watchStatus: 'started', distance: 0, speedVirtual: 8 });
        let prev = 0;
        for (let i = 1; i <= 600; i++) {
            t = i * 1000 / 60;
            if (i % 15 === 0) a.emit({ distance: 6 * t / 1000 });   // Auuki slower than speed says
            const f = bridge.frame();
            expect(f.distance).toBeGreaterThanOrEqual(prev - 1e-9);
            prev = f.distance;
        }
        a.emit({ watchStatus: 'paused' });
        const frozen = bridge.frame().distance;
        for (let i = 0; i < 120; i++) { t += 16; bridge.frame(); }
        expect(Math.abs(bridge.frame().distance - a.db.distance)).toBeLessThan(Math.abs(frozen - a.db.distance) + 1e-6);
        expect(bridge.frame().speed).toBe(0);
        bridge.destroy();
    });

    test('feeds the road grade back in 0.5 % steps at most once a second', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => t });
        a.emit({ watchStatus: 'started', distance: 3000, speedVirtual: 4 });
        for (let i = 1; i <= 60 * 30; i++) { t = i * 1000 / 60; if (i % 15 === 0) a.emit({ distance: 3000 + 4 * t / 1000 }); bridge.frame(); }
        const grades = a.sent.filter(s => s[0] === 'grade').map(s => s[1]);
        expect(grades.length).toBeGreaterThan(0);
        expect(grades.length).toBeLessThanOrEqual(31);
        for (const g of grades) expect(g * 2).toBe(Math.round(g * 2));
        const expected = Math.round(route.gradeAtDistance(a.db.distance) * 2) / 2;
        expect(Math.abs(grades[grades.length - 1] - expected)).toBeLessThanOrEqual(0.5);
        bridge.destroy();
    });

    test('does not override grade when the workout step prescribes slope', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => t });
        a.emit({ watchStatus: 'started', distance: 2000, speedVirtual: 4, workout: { intervals: [{ steps: [{ duration: 60, slope: 3 }] }] } });
        for (let i = 1; i <= 300; i++) { t = i * 16; bridge.frame(); }
        expect(a.sent.filter(s => s[0] === 'grade')).toHaveLength(0);
        bridge.destroy();
    });

    test('turning the world off returns Auuki to a flat road', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => t });
        a.emit({ watchStatus: 'started', distance: 3000, speedVirtual: 4 });
        t = 16; bridge.frame();
        bridge.setEnabled(false);
        expect(a.sent[a.sent.length - 1]).toEqual(['grade', 0]);
        bridge.destroy();
    });

    test('optional GPS positions are FIT semicircles on the real road', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, gps: true, now: () => t });
        a.emit({ watchStatus: 'started', distance: 0, speedVirtual: 4 });
        t = 16; bridge.frame();
        const gps = a.sent.find(s => s[0] === 'gps')[1];
        expect(gps.position_lat / 2 ** 31 * 180).toBeCloseTo(45.0557, 3);   // Bourg-d'Oisans
        expect(gps.position_long / 2 ** 31 * 180).toBeCloseTo(6.0311, 3);
        bridge.destroy();
    });

    test('trainer-speed mode measures speed from Auuki distance', () => {
        let t = 0;
        const a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => t });
        a.emit({ watchStatus: 'started', distance: 0, speedVirtual: 0, speed: 99, sources: { virtualState: 'speed' } });
        for (let i = 1; i <= 40; i++) { t = i * 250; a.emit({ distance: 7 * t / 1000 }); bridge.frame(); }
        expect(bridge.frame().speed).toBeCloseTo(7, 1);
        bridge.destroy();
    });
});

describe('trainer ownership (SIM, workout end, GPS)', () => {
    const grades = a => a.sent.filter(x => x[0] === 'grade').map(x => x[1]);
    const run = (a, bridge, clock, ms) => { const end = clock.t + ms; while (clock.t < end) { clock.t += 50; bridge.tick(); } };

    test('Road feel sends the TRUE grade; difficulty goes to Auuki\'s trainer layer', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => clock.t });
        a.emit({ watchStatus: 'started', distance: 3000 });
        bridge.requestMode('sim');
        expect(a.db.mode).toBe('sim');
        bridge.setSimDifficulty(0.5);
        expect(a.db.simDifficulty).toBe(0.5);
        run(a, bridge, clock, 3000);
        expect(grades(a).pop()).toBe(Math.round(route.gradeAtDistance(3000) * 2) / 2);
        bridge.destroy();
    });

    test('waits for the trainer control point after a mode switch, then re-sends in SIM', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => clock.t });
        a.emit({ watchStatus: 'started', distance: 3000 });
        bridge.requestMode('sim');
        run(a, bridge, clock, 1000);
        expect(grades(a)).toHaveLength(0);           // held for 1.2 s
        run(a, bridge, clock, 600);
        expect(grades(a)).toHaveLength(1);
        run(a, bridge, clock, 9000);                 // same grade (paused distance), re-sent ~every 4 s
        expect(grades(a).length).toBeGreaterThanOrEqual(3);
        bridge.destroy();
    });

    test('stays out of SIM that Auuki chose (workout end or slope steps)', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => clock.t });
        a.emit({ watchStatus: 'started', distance: 3000, mode: 'sim', workoutStatus: 'done', slopeTarget: 0 });
        run(a, bridge, clock, 5000);
        expect(grades(a)).toHaveLength(0);
        a.emit({ workoutStatus: 'started' });        // still Auuki's SIM
        run(a, bridge, clock, 5000);
        expect(grades(a)).toHaveLength(0);
        bridge.destroy();
    });

    test('re-syncs when Auuki changes the slope itself', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, now: () => clock.t });
        a.emit({ watchStatus: 'paused', distance: 3000 });
        run(a, bridge, clock, 1500);
        const g = grades(a).pop();
        a.emit({ slopeTarget: 0 });                  // e.g. a session reset
        run(a, bridge, clock, 1500);
        expect(a.db.slopeTarget).toBe(g);
        bridge.destroy();
    });

    test('turning the world off undoes Road feel and clears GPS', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, gps: true, now: () => clock.t });
        a.emit({ watchStatus: 'started', distance: 3000 });
        bridge.requestMode('sim');
        run(a, bridge, clock, 2000);
        bridge.setEnabled(false);
        expect(a.db.mode).toBe('erg');
        expect(a.db.slopeTarget).toBe(0);
        expect(a.sent.filter(x => x[0] === 'gps').pop()[1]).toEqual({ position_lat: 0, position_long: 0 });
        bridge.destroy();
    });

    test('switching GPS off clears the last position', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, gps: true, now: () => clock.t });
        a.emit({ watchStatus: 'started', distance: 100 });
        run(a, bridge, clock, 1200);
        bridge.setGps(false);
        expect(a.sent.filter(x => x[0] === 'gps').pop()[1]).toEqual({ position_lat: 0, position_long: 0 });
        bridge.destroy();
    });

    test('a bridge created disabled sends nothing', () => {
        const clock = { t: 0 }, a = fakeAuuki();
        const bridge = createBridge({ win: a.win, route, enabled: false, now: () => clock.t });
        a.emit({ watchStatus: 'started', distance: 3000 });
        run(a, bridge, clock, 3000);
        expect(a.sent).toHaveLength(0);
        bridge.destroy();
    });
});

test('bridge starts from Auuki state captured before the world loaded', () => {
    const a = fakeAuuki();
    a.db.distance = 1234; a.db.watchStatus = 'paused';
    const bridge = createBridge({ win: a.win, route, initialDb: a.db, now: () => 0 });
    const f = bridge.frame();
    expect(f.connected).toBe(true);
    expect(f.distance).toBe(1234);
    bridge.destroy();
});
