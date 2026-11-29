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
    'db:intervalIndex', 'db:lapTime', 'db:workout', 'db:weight', 'db:ftp', 'db:workoutStatus',
    'db:slopeTarget', 'db:simDifficulty',
];

export function createBridge({ win = globalThis.window, route, startOffset = 0, gps = false, simDifficulty = 1, initialDb = null, now = () => performance.now(), autoTick = win === globalThis.window, enabled: startEnabled = true, roadFeel: startRoadFeel = false } = {}) {
    let db = initialDb;
    let lastDistance = db?.distance ?? 0, lastDistanceAt = 0, displayDistance = db?.distance ?? 0, lastFrameAt = 0, measuredSpeed = 0;
    let lastGrade = null, lastGradeAt = -Infinity, lastGpsAt = -Infinity;
    let enabled = startEnabled;
    let roadFeel = startRoadFeel;   // the rider asked for SIM through the world (free rides only)
    let holdUntil = 0;         // let the trainer's control point settle after a mode switch
    let gpsSent = false;
    const stats = { gradesSent: 0, gpsSent: 0, events: 0 };

    const onDb = e => {
        db = e.detail?.data ?? db;
        stats.events++;
        // The rider (or a workout step) put Auuki back in ERG: the world no longer owns SIM.
        if (roadFeel && db && db.mode !== 'sim' && now() > holdUntil) roadFeel = false;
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

    // The world sends the TRUE road grade. Trainer difficulty is applied by Auuki's trainer layer
    // (db.simDifficulty), so the speed model, FIT grade and altitude stay true to the road.
    function sendGrade(t, distance) {
        if (!enabled || !db || workoutOwnsGrade()) return;
        if (db.workoutStatus === 'done') return;            // Auuki flattens the road after a workout
        if (db.mode === 'sim' && !roadFeel) return;         // SIM that Auuki chose (slope steps, workout end)
        if (t < holdUntil || t - lastGradeAt < 1000) return;
        const pct = Math.round(route.gradeAtDistance(distance, startOffset) * 2) / 2;
        // Compare with Auuki's actual value (it may change it itself), and in SIM re-send now and
        // then: the FTMS control point drops a write while the previous one is still pending.
        const due = pct !== db.slopeTarget || pct !== lastGrade || (db.mode === 'sim' && t - lastGradeAt > 4000);
        if (!due) return;
        lastGrade = pct; lastGradeAt = t;
        stats.gradesSent++;
        dispatch('ui:slope-target-set', pct);
    }

    function sendGps(t, s) {
        if (!gps || !enabled || !running() || t - lastGpsAt < 1000) return;
        lastGpsAt = t;
        stats.gpsSent++;
        gpsSent = true;
        dispatch('course:position', route.semicirclesAt(s));
    }
    function clearGps() {   // Auuki keeps the last position in every later record otherwise
        if (!gpsSent) return;
        gpsSent = false;
        dispatch('course:position', { position_lat: 0, position_long: 0 });
    }
    // Auuki's distance as of now (it updates a few times per second).
    function predictedDistance(t) {
        return running() ? lastDistance + speed() * clamp((t - lastDistanceAt) / 1000, 0, 1.5) : lastDistance;
    }
    // Grade and GPS run on their own timer, so they keep flowing while the tab is hidden or another
    // Auuki page is open (requestAnimationFrame stops then).
    function tick() {
        const t = now(), d = predictedDistance(t);
        sendGrade(t, d);
        sendGps(t, route.position(d, startOffset).s);
    }
    const timer = autoTick ? setInterval(tick, 250) : null;

    return {
        stats,
        connected: () => db !== null,
        raw: () => db,
        tick,
        setGps(v) { gps = !!v; if (!gps) clearGps(); },
        setSimDifficulty(v) { simDifficulty = clamp(+v || 0, 0, 1); dispatch('ui:sim-difficulty-set', simDifficulty); },
        // Free rides only: Auuki has no SIM button and switches ERG back on for workout power steps.
        requestMode(mode) {
            if (mode !== 'sim' && mode !== 'erg') return;
            roadFeel = mode === 'sim';
            dispatch('ui:mode-set', mode);
            holdUntil = now() + 1200; lastGrade = null;
        },
        roadFeel: () => roadFeel,
        hasPowerTargets() {
            const st = db?.workout?.intervals?.[db.intervalIndex]?.steps?.[db.stepIndex];
            return st?.power !== undefined;
        },
        setEnabled(v) {
            enabled = !!v;
            if (enabled) return;
            // Leaving the world: back to a flat road and ERG (if the world put the trainer in SIM),
            // and no stale GPS point in the recording, unless the workout owns grade.
            if (roadFeel && db?.mode === 'sim') dispatch('ui:mode-set', 'erg');
            roadFeel = false;
            if (db && !workoutOwnsGrade() && db.slopeTarget) dispatch('ui:slope-target-set', 0);
            lastGrade = 0;
            clearGps();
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
            const predicted = predictedDistance(t);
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
                simDifficulty: db?.simDifficulty ?? simDifficulty,
                roadFeel,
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
        destroy() { if (timer) clearInterval(timer); for (const name of DB_EVENTS) win.removeEventListener(name, onDb); },
    };
}
