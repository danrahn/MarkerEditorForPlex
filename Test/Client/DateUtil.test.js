import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDisplayDate, getFullDate } from '../../Client/Script/DateUtil.js';

function setBodyWidth(width) {
    Object.defineProperty(document.body, 'clientWidth', {
        configurable : true,
        value : width,
    });
}

function dateDiff(msOffset) {
    return new Date(Date.now() - msOffset);
}

function expectTime(date, expectedTime, description) {
    expect(getDisplayDate(date), description).toBe(expectedTime);
}

function expectPastFuture(diff, dateString, description) {
    expectTime(dateDiff(diff + 500), `${dateString} ago`, `${description} (past)`);
    expectTime(dateDiff(-(diff + 500)), `In ${dateString}`, `${description} (future)`);
}

describe('DateUtil', () => {
    beforeEach(() => {
        setBodyWidth(1024);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('returns Just Now for nearby timestamps', () => {
        expectTime(new Date(), 'Just Now', 'current time');
        expectTime(dateDiff(14_000), 'Just Now', '14 seconds ago');
        expectTime(dateDiff(-14_000), 'Just Now', '14 seconds in the future');
    });

    it('formats seconds and minutes', () => {
        expectPastFuture(16_000, '16 seconds', '16 seconds');
        expectPastFuture(59_000, '59 seconds', '59 seconds');
        expectPastFuture(60_000, '1 minute', '1 minute');
        expectPastFuture(59 * 60_000, '59 minutes', '59 minutes');
    });

    it('formats hours and days', () => {
        const oneDay = 24 * 60 * 60 * 1000;
        expectPastFuture(60 * 60 * 1000, '1 hour', '1 hour');
        expectPastFuture(119 * 60 * 1000, '1 hour', '119 minutes');
        expectPastFuture(2 * 60 * 60 * 1000, '2 hours', '2 hours');
        expectPastFuture(oneDay, '1 day', '1 day');
        expectPastFuture(13 * oneDay, '13 days', '13 days');
    });

    it('formats weeks months and years', () => {
        const oneDay = 24 * 60 * 60 * 1000;
        const oneYear = 367 * oneDay;

        expectPastFuture(14 * oneDay, '2 weeks', '2 weeks');
        expectPastFuture(28 * oneDay, '4 weeks', '4 weeks');
        expectPastFuture(29 * oneDay, '1 month', '1 month');
        expectPastFuture(364 * oneDay, '12 months', '12 months');
        expectPastFuture(oneYear, '1 year', '1 year');
        expectPastFuture(2 * oneYear, '2 years', '2 years');
    });

    it('bases years on elapsed time, not calendar years', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 0, 5, 12));

        expectTime(new Date(2024, 11, 20, 12), '1 year ago', 'Just over a year, spanning two new years');
        expectTime(new Date(2023, 11, 20, 12), '2 years ago', 'Just over two years, spanning three new years');
        expectTime(new Date(2027, 1, 1, 12), 'In 1 year', 'Just over a year in the future');
    });

    it('uses compact units on small screens', () => {
        setBodyWidth(500);

        expectTime(dateDiff(60_500), '1m ago', 'compact minute display');
        expectTime(dateDiff(2 * 60 * 60 * 1000 + 500), '2h ago', 'compact hour display');
        expectTime(dateDiff(-(14 * 24 * 60 * 60 * 1000 + 500)), 'In 2w', 'compact week display');
        expectTime(dateDiff(-(367 * 24 * 60 * 60 * 1000 + 500)), 'In 1y', 'compact year display');
    });

    it('returns a long-form date string', () => {
        const d = new Date('7/7/1999 13:01:01');
        expect(getFullDate(d)).toBe('July 7, 1999 at 1:01 PM');
    });
});
