/** @jest-environment jsdom */
import { models } from '../../src/models/models.js';

describe('virtual speed model', () => {
    test('uses the rider weight setting (CATHILL fix)', () => {
        models.virtualState.onWeight(72.6);
        expect(models.virtualState.mass).toBeCloseTo(72.6 + models.virtualState.equipmentWeight, 5);
    });
});
