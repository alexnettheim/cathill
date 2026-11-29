/** @jest-environment node */
import { QUALITY, QUALITY_LEVELS, normLevel, autoQuality } from '../../src/world/quality.js';

describe('CATHILL World quality levels', () => {
    test('every level defines the same knobs, cheaper as the level drops', () => {
        const keys = o => JSON.stringify(Object.keys(o).sort());
        for (const l of QUALITY_LEVELS) expect(keys(QUALITY[l])).toBe(keys(QUALITY.high));
        for (let i = 1; i < QUALITY_LEVELS.length; i++) {
            const a = QUALITY[QUALITY_LEVELS[i - 1]], b = QUALITY[QUALITY_LEVELS[i]];
            expect(b.trees.tris).toBeLessThan(a.trees.tris);
            expect(b.impostors.cullFrom).toBeLessThan(a.impostors.cullFrom);
            expect(b.buildings.drawDist).toBeLessThan(a.buildings.drawDist);
            expect(b.pixelRatio.max).toBeLessThan(a.pixelRatio.max);
        }
        expect(QUALITY.medium.pixelRatio.max).toBe(1.25);
        expect(QUALITY.low.pixelRatio.max).toBe(1.0);
        expect(normLevel('nonsense')).toBe('high');
    });

    test('steps down after ~5 s of low fps at the pixel-ratio floor, not before', () => {
        const a = autoQuality();
        for (let k = 0; k < 4; k++) expect(a.sample(60, 2.5, false, true, 0)).toBe(0);   // settle past the hold time
        expect(a.sample(30, 2.5, false, false, 0)).toBe(0);    // low fps but resolution can still drop
        expect(a.sample(30, 2.5, true, false, 0)).toBe(0);     // 2.5 s at the floor
        expect(a.sample(30, 2.5, true, false, 0)).toBe(-1);    // 5 s at the floor
        expect(a.sample(30, 2.5, true, false, 2)).toBe(0);     // never below Low
    });

    test('steps up only after ~20 s of headroom at the ceiling, with a hold after changes', () => {
        const a = autoQuality();
        let up = 0, t = 0;
        while (!up && t < 60) { up = a.sample(70, 2.5, false, true, 1); t += 2.5; }
        expect(up).toBe(1);
        expect(t).toBeGreaterThanOrEqual(20);
        expect(a.sample(70, 2.5, false, true, 0)).toBe(0);     // already High
    });

    test('a level it could not hold is blocked from coming back for minutes', () => {
        const a = autoQuality();
        let t = 0;
        while (a.sample(70, 2.5, false, true, 1) !== 1) t += 2.5;            // Medium → High
        let down = 0; for (let k = 0; k < 12 && !down; k++) down = a.sample(30, 2.5, true, false, 0);
        expect(down).toBe(-1);                                               // High → Medium within a minute
        let again = 0; for (let k = 0; k < 40 && !again; k++) again = a.sample(70, 2.5, false, true, 1);
        expect(again).toBe(0);                                               // 100 s later still blocked
    });
});
