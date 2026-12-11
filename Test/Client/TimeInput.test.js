import { describe, expect, it } from 'vitest';

import { msToHms, pad0 } from '../../Client/Script/Common.js';
import { roundDelta, TimeInput } from '../../Client/Script/TimeInput.js';
import { TimeExpression } from '../../Client/Script/TimeExpression.js';

/**
 * Tests for the time formatter (msToHms) and its round-trip pairing with TimeExpression. These functions
 * are the foundation of every TimeInput in the app - so it _really_ needs to work.
 */

describe('msToHms', () => {
    it('formats sub-second values with leading zeros', () => {
        expect(msToHms(0)).toBe('00:00.000');
        expect(msToHms(1)).toBe('00:00.001');
        expect(msToHms(500)).toBe('00:00.500');
        expect(msToHms(999)).toBe('00:00.999');
    });

    it('formats seconds and milliseconds', () => {
        expect(msToHms(1000)).toBe('00:01.000');
        expect(msToHms(1500)).toBe('00:01.500');
        expect(msToHms(12345)).toBe('00:12.345');
        expect(msToHms(59999)).toBe('00:59.999');
    });

    it('formats minutes', () => {
        expect(msToHms(60000)).toBe('01:00.000');
        expect(msToHms(62050)).toBe('01:02.050');
        expect(msToHms(599000)).toBe('09:59.000');
    });

    it('includes hours only when the value exceeds 1 hour', () => {
        expect(msToHms(3599999)).toBe('59:59.999');
        expect(msToHms(3600000)).toBe('1:00:00.000');
        expect(msToHms(3661050)).toBe('1:01:01.050');
    });

    it('handles negative values', () => {
        expect(msToHms(-1)).toBe('-00:00.001');
        expect(msToHms(-1000)).toBe('-00:01.000');
        expect(msToHms(-60000)).toBe('-01:00.000');
        expect(msToHms(-3600000)).toBe('-1:00:00.000');
    });

    it('treats positive and negative zero distinctly via the sign bit', () => {
        expect(msToHms(0)).toBe('00:00.000');
        expect(msToHms(-0)).toBe('-00:00.000');
    });

    it('minify removes leading zero on minutes and trailing zeros on millis', () => {
        expect(msToHms(5050, true)).toBe('0:05.05');
        expect(msToHms(60000, true)).toBe('1:00');
        expect(msToHms(62050, true)).toBe('1:02.05');
        expect(msToHms(3661050, true)).toBe('1:01:01.05');
    });
});

describe('pad0', () => {
    it('pads small numbers with leading zeros to the requested width', () => {
        expect(pad0(0, 2)).toBe('00');
        expect(pad0(5, 2)).toBe('05');
        expect(pad0(99, 2)).toBe('99');
        expect(pad0(100, 2)).toBe('100');
        expect(pad0(1, 3)).toBe('001');
    });
});

describe('msToHms <-> TimeExpression round-trip', () => {
    /** Build a TimeExpression in plain mode (no marker/chapter refs needed). */
    const expr = () => new TimeExpression(null /*markers*/, null /*chapters*/, false /*isEnd*/, true /*plainOnly*/);

    /** Format ms, then parse back. */
    const roundTrip = (ms) => {
        const formatted = msToHms(ms);
        const e = expr();
        e.parse(formatted, true /*force*/);
        return e.state().ms;
    };

    it('round-trips plain timestamps', () => {
        const values = [0, 1, 500, 1000, 12345, 60000, 62050, 3600000, 3661050];
        for (const ms of values) {
            expect(roundTrip(ms)).toBe(ms);
        }
    });

    it('round-trips negative timestamps', () => {
        const values = [-1, -500, -1000, -60000, -3600000];
        for (const ms of values) {
            expect(roundTrip(ms)).toBe(ms);
        }
    });
});

describe('roundDelta', () => {
    // roundDelta(currentMs, maxMs, factorMs) returns the delta needed to round currentMs to the nearest factor.
    it('returns 0 when already aligned to the factor', () => {
        expect(roundDelta(5000, 15000, 5000)).toBe(0);
        expect(roundDelta(1000, 2000, 1000)).toBe(0);
        expect(roundDelta(0, 2000, 500)).toBe(0);
    });

    it('rounds up when crossing the half-factor threshold', () => {
        // 1234 ms -> 1000 ms with factor=1000 (rounds toward nearest; 234 < 500 means round down)
        expect(1234 + roundDelta(1234, 2000, 1000)).toBe(1000);
        // 1555 ms -> nearest 1000 is 2000, but max is 1999 - so it rounds DOWN.
        expect(1555 + roundDelta(1555, 1999, 1000)).toBe(1000);
        // 7600 with factor=5000, max=15000 -> nearest is 10000 (7600 + 2400)
        expect(7600 + roundDelta(7600, 15000, 5000)).toBe(10000);
    });

    it('does not exceed the maximum value', () => {
        // 1555 should NOT round up to 2000 if max is 1999.
        expect(1555 + roundDelta(1555, 1999, 1000)).toBeLessThanOrEqual(1999);
        // 7600 with max=15000 -> 10000 is within bounds.
        expect(7600 + roundDelta(7600, 15000, 5000)).toBeLessThanOrEqual(15000);
    });
});

describe('TimeInput modifier keys', () => {
    /**
     * Press a key in a time input, returning whether the browser's default action
     * was blocked, and the value of the input afterwards.
     * @param {string} value The initial value of the input
     * @param {string} key
     * @param {KeyboardEventInit} modifiers */
    const press = (value, key, modifiers={}) => {
        const input = new TimeInput({}).input();
        input.value = value;
        const e = new KeyboardEvent('keydown', { key : key, bubbles : true, cancelable : true, ...modifiers });
        input.dispatchEvent(e);
        return { blocked : e.defaultPrevented, value : input.value };
    };

    const plain = '00:10.000';
    const expression = '=M1S+10.000';

    for (const modifier of ['ctrlKey', 'metaKey']) {
        it(`leaves browser shortcuts alone with ${modifier}`, () => {
            for (const value of [plain, expression]) {
                for (const key of ['a', 'c', 'v', 'x', 'z']) {
                    expect(press(value, key, { [modifier] : true }), `${key} in ${value}`).toEqual({ blocked : false, value : value });
                }

                expect(press(value, 'Z', { [modifier] : true, shiftKey : true })).toEqual({ blocked : false, value : value });
            }
        });

        it(`does not adjust the time with ${modifier}`, () => {
            for (const value of [plain, expression]) {
                for (const key of ['-', '=', '_', '+', '[', ']', '{', '}', '\\', '|', 'o', 'p', 'O', 'P']) {
                    expect(press(value, key, { [modifier] : true }), `${key} in ${value}`).toEqual({ blocked : false, value : value });
                }
            }
        });
    }

    it('still blocks invalid characters without a modifier', () => {
        for (const value of [plain, expression]) {
            for (const key of ['a', 'c', 'v', 'x', 'z']) {
                expect(press(value, key), `${key} in ${value}`).toEqual({ blocked : true, value : value });
            }
        }
    });

    it('still adjusts the time without a modifier', () => {
        expect(press(plain, ']')).toEqual({ blocked : true, value : '00:11.000' });
        expect(press(plain, ']', { altKey : true })).toEqual({ blocked : true, value : '00:15.000' });
    });
});
