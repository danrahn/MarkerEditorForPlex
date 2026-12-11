import { describe, expect, it } from 'vitest';

import { timeToMs } from '../../Client/Script/Common.js';

describe('timeToMs', () => {
    it('parses raw milliseconds', () => {
        expect(timeToMs('1005')).toBe(1005);
        expect(timeToMs('0')).toBe(0);
    });

    it('parses seconds.milliseconds without losing precision', () => {
        // 1.005 * 1000 and 1.001 * 1000 are slightly below the expected integer in floating point.
        expect(timeToMs('1.005')).toBe(1005);
        expect(timeToMs('1.001')).toBe(1001);
        expect(timeToMs('4.35')).toBe(4350);
        expect(timeToMs('0.5')).toBe(500);
        expect(timeToMs('-1.005')).toBe(-1005);
    });

    it('ignores seconds.milliseconds digits past milliseconds', () => {
        expect(timeToMs('1.0005')).toBe(1000);
        expect(timeToMs('1.0059')).toBe(1005);
        expect(timeToMs('-1.0005')).toBe(-1000);
    });

    it('returns NaN for invalid input', () => {
        expect(timeToMs('.')).toBeNaN();
        expect(timeToMs('abc')).toBeNaN();
    });

    it('parses hh:mm:ss.mmm input', () => {
        expect(timeToMs('00:01.005')).toBe(1005);
        expect(timeToMs('01:02:03.4')).toBe(3723400);
        expect(timeToMs('00:01.0059')).toBe(1005);
        expect(timeToMs('-00:01.005', true /*allowNegative*/)).toBe(-1005);
        expect(timeToMs('-00:01.005')).toBeNaN();
    });
});
