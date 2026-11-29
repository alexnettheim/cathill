// CATHILL World: quality levels, defined in one place.
//
// Each level sets every knob that costs GPU time. Scene modules read `ctx.quality` when they are
// built and get every change through `ctx.onQuality` (a list of fn(level, params) callbacks that
// any module, e.g. terrain.js, can push to). world.js owns the automatic choice: it starts at the
// level remembered in the settings, steps down when the frame rate stays low at the lowest pixel
// ratio of the level and steps back up only after a long stretch of headroom (see autoQuality).

export const QUALITY_LEVELS = ['high', 'medium', 'low'];

export const QUALITY = {
    high: {
        label: 'High',
        trees: { cap: 125, tris: 190000, radius: 115, shadowCap: 40, shadowTris: 60000, shadowRadius: 45 },
        impostors: { thinFrom: 6000, cullFrom: 13500, keep: 0.34 },
        plants: { radius: 55 },
        buildings: { drawDist: 7500, windowDist: 2500 },
        riderShadow: true, shadowMap: 2048,
        rider: { physical: true, sheen: true, detail: true, segs: 10 },   // rider.js: physical kit with sheen, knit bump and wordmark
        pixelRatio: { max: 1.5, min: 1.0 },   // min is also capped at 0.75 × devicePixelRatio
    },
    medium: {
        label: 'Medium',
        trees: { cap: 80, tris: 110000, radius: 80, shadowCap: 20, shadowTris: 28000, shadowRadius: 32 },
        impostors: { thinFrom: 4500, cullFrom: 10000, keep: 0.3 },
        plants: { radius: 40 },
        buildings: { drawDist: 5500, windowDist: 1000 },
        riderShadow: true, shadowMap: 1536,
        rider: { physical: true, sheen: false, detail: true, segs: 10 },
        pixelRatio: { max: 1.25, min: 0.85 },
    },
    low: {
        label: 'Low',
        trees: { cap: 40, tris: 50000, radius: 55, shadowCap: 0, shadowTris: 0, shadowRadius: 0 },
        impostors: { thinFrom: 3000, cullFrom: 7500, keep: 0.25 },
        plants: { radius: 25 },
        buildings: { drawDist: 4000, windowDist: 450 },
        riderShadow: false, shadowMap: 1024,
        rider: { physical: false, sheen: false, detail: false, segs: 6 },   // standard materials, no clear coat
        pixelRatio: { max: 1.0, min: 0.75 },
    },
};

export const normLevel = l => QUALITY_LEVELS.includes(l) ? l : 'high';

// Automatic level choice from 2.5 s fps samples, with hysteresis:
//   down: pixel ratio already at the level's floor and fps < DOWN_FPS for DOWN_S seconds;
//   up:   pixel ratio at the level's ceiling and fps > UP_FPS for UP_S seconds, never within
//         HOLD_S of the last change, and blocked for BLOCK_S after a quick up-then-down bounce.
export function autoQuality({ DOWN_FPS = 45, UP_FPS = 58, DOWN_S = 5, UP_S = 20, HOLD_S = 10, BLOCK_S = 300 } = {}) {
    let low = 0, high = 0, sinceChange = 1e9, lastUpAt = -1e9, blockUntil = 0, t = 0;
    return {
        // returns -1 (step down), +1 (step up) or 0
        sample(fps, seconds, atFloor, atCeil, level) {
            t += seconds; sinceChange += seconds;
            low = fps < DOWN_FPS && atFloor ? low + seconds : 0;
            high = fps > UP_FPS && atCeil ? high + seconds : 0;
            if (sinceChange < HOLD_S) return 0;
            if (low >= DOWN_S && level < QUALITY_LEVELS.length - 1) {
                if (t - lastUpAt < 60) blockUntil = t + BLOCK_S;   // it went up and could not hold it
                low = high = 0; sinceChange = 0; return -1;
            }
            if (high >= UP_S && level > 0 && t >= blockUntil) { low = high = 0; sinceChange = 0; lastUpAt = t; return 1; }
            return 0;
        },
        reset() { low = high = 0; sinceChange = 0; },
    };
}
