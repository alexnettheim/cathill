// CATHILL World ⇄ Auuki bridge.
//
// Auuki stays the single source of truth: Bluetooth, ERG, the workout clock, the speed model and the
// recording. The world only reads Auuki's state and feeds one thing back: the road grade.
//
//   Auuki db:* window events ──► bridge.state()  ──► rider position = route.position(db.distance)
//   route grade at position  ──► "ui:slope-target-set" (percent, 0.5 % steps, ≤ 1 Hz, on change)
//
// In ERG the trainer ignores slopeTarget (Auuki only calls setSimulation in SIM mode), so the workout
// is unchanged while Auuki's virtual speed, distance and altitude follow the climb. In SIM the same
// grade becomes trainer resistance.

import { clamp } from './route.js';

const DB_EVENTS = [
    'db:power', 'db:power1s', 'db:cadence', 'db:heartRate', 'db:speed', 'db:speedVirtual',
    'db:distance', 'db:watchStatus', 'db:elapsed', 'db:mode', 'db:sources', 'db:stepIndex',
    'db:intervalIndex', 'db:lapTime', 'db:workout', 'db:weight', 'db:ftp',
];

export function createBridge({ win = globalThis.window, route, startOffset = 0, gps = false, simDifficulty = 1, initialDb = null, now = () => performance.now() } = {}) {
    let db = initialDb;
    let lastDistance = db?.distance ?? 0, lastDistanceAt = 0, displayDistance = db?.distance ?? 0, lastFrameAt = 0, measuredSpeed = 0;
    let lastGrade = null, lastGradeAt = -Infinity, lastGpsAt = -Infinity;
    let enabled = true;
    const stats = { gradesSent: 0, gpsSent: 0, events: 0 };

    const onDb = e => {
        db = e.detail?.data ?? db;
        stats.events++;
        if (db && db.distance !== lastDistance) {
            // A new session (or reset) drops distance back: snap instead of rewinding slowly.
            const t = now();
            if (db.distance < lastDistance - 1) { displayDistance = db.distance; measuredSpeed = 0; }
            else if (lastDistanceAt && t > lastDistanceAt) {
                const rate = (db.distance - lastDistance) / ((t - lastDistanceAt) / 1000);
                measuredSpeed += (clamp(rate, 0, 40) - measuredSpeed) * 0.5;
            }
            lastDistance = db.distance;
            lastDistanceAt = t;
        }
    };
    for (const name of DB_EVENTS) win.addEventListener(name, onDb);

    const dispatch = (type, data) => win.dispatchEvent(new CustomEvent(type, { detail: { data } }));
    const running = () => db?.watchStatus === 'started';
    const speedSource = () => db?.sources?.virtualState ?? 'power';
    // m/s. With Auuki's default power-based virtual state use its own speed; otherwise measure the
    // rate at which Auuki's distance grows, which is unit-safe whatever the speed source.
    const speed = () => (speedSource() === 'power' ? db?.speedVirtual : measuredSpeed) || 0;

    // When the workout itself prescribes grade (slope steps) or Auuki is riding one of its own
    // courses, the world must not fight it.
    function workoutOwnsGrade() {
        const w = db?.workout;
        if (!w) return false;
        if (w.points) return true;
        return w.intervals?.[db.intervalIndex]?.steps?.[db.stepIndex]?.slope !== undefined;
    }

    function sendGrade(t, distance) {
        if (!enabled || !db || workoutOwnsGrade()) return;
        // In SIM the grade becomes trainer resistance, so it can be scaled like a "trainer difficulty"
        // setting. In ERG it only drives Auuki's speed model, so it stays the true road grade.
        const road = route.gradeAtDistance(distance, startOffset);
        const scaled = db.mode === 'sim' ? road * simDifficulty : road;
        const pct = Math.round(scaled * 2) / 2;
        if (pct === lastGrade || t - lastGradeAt < 1000) return;
        lastGrade = pct; lastGradeAt = t;
        stats.gradesSent++;
        dispatch('ui:slope-target-set', pct);
    }

    function sendGps(t, s) {
        if (!gps || !enabled || !running() || t - lastGpsAt < 1000) return;
        lastGpsAt = t;
        stats.gpsSent++;
        dispatch('course:position', route.semicirclesAt(s));
    }

    return {
        stats,
        connected: () => db !== null,
        raw: () => db,
        setGps(v) { gps = !!v; },
        setSimDifficulty(v) { simDifficulty = clamp(+v || 0, 0, 1); lastGrade = null; lastGradeAt = -Infinity; },
        // Free rides only: Auuki has no SIM button and switches ERG back on for workout power steps.
        requestMode(mode) { if (mode === 'sim' || mode === 'erg') dispatch('ui:mode-set', mode); lastGrade = null; lastGradeAt = -Infinity; },
        hasPowerTargets() {
            const st = db?.workout?.intervals?.[db.intervalIndex]?.steps?.[db.stepIndex];
            return st?.power !== undefined;
        },
        setEnabled(v) {
            enabled = !!v;
            // Leaving the world: put Auuki back on a flat road unless the workout owns grade.
            if (!enabled && db && !workoutOwnsGrade() && lastGrade) { dispatch('ui:slope-target-set', 0); lastGrade = 0; }
        },
        // Call once per animation frame. Returns everything the renderer needs.
        frame() {
            const t = now();
            const dt = lastFrameAt ? Math.min(0.25, (t - lastFrameAt) / 1000) : 0;
            lastFrameAt = t;
            const isRunning = running();
            const v = isRunning ? speed() : 0;
            // Auuki updates distance a few times per second; extrapolate with its own speed for a
            // smooth 60 fps, then ease towards it. Never run backwards while riding.
            const predicted = isRunning ? lastDistance + v * clamp((t - lastDistanceAt) / 1000, 0, 1.5) : lastDistance;
            const next = displayDistance + (predicted - displayDistance) * (1 - Math.exp(-dt * 5));
            displayDistance = isRunning ? Math.max(displayDistance, next) : next;
            if (Math.abs(predicted - displayDistance) > 50) displayDistance = predicted; // large jump: snap
            const pos = route.position(displayDistance, startOffset);
            sendGrade(t, predicted);
            sendGps(t, pos.s);
            const iv = db?.workout?.intervals?.[db.intervalIndex];
            return {
                connected: db !== null,
                running: isRunning,
                distance: displayDistance,
                recordedDistance: lastDistance,
                s: pos.s, dir: pos.dir, lap: pos.lap,
                speed: v,
                grade: route.grade(pos.s) * pos.dir * 100,
                power: db?.power1s ?? db?.power ?? 0,
                powerTarget: db?.powerTarget ?? 0,
                cadence: db?.cadence ?? 0,
                heartRate: db?.heartRate ?? 0,
                mode: db?.mode ?? 'erg',
                simDifficulty,
                freeRide: db !== null && db?.workout?.intervals?.[db.intervalIndex]?.steps?.[db.stepIndex]?.power === undefined,
                speedSource: speedSource(),
                workoutOwnsGrade: workoutOwnsGrade(),
                // Auuki counts lapTime down: it is the time left in the current interval.
                intervalLeft: db?.lapTime ?? 0,
                intervalDuration: db?.intervalDuration ?? iv?.duration ?? 0,
                intervalIndex: db?.intervalIndex ?? 0,
                workoutName: db?.workout?.meta?.name ?? '',
            };
        },
        destroy() { for (const name of DB_EVENTS) win.removeEventListener(name, onDb); },
    };
}
