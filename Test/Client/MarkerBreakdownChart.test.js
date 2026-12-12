import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getMarkerStats = vi.hoisted(() => vi.fn());
/** @type {{ points: object[], radius: number }[]} The options of every chart that was created. */
const charts = vi.hoisted(() => []);

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({ animateOpacity : vi.fn() }));
vi.mock('../../Client/Script/Chart.js', () => ({
    getPieChart : (options) => {
        charts.push(options);
        const chart = document.createElement('div');
        chart.id = 'testChart';
        return chart;
    },
    PieChartOptions : class {
        constructor(points, radius) {
            this.points = points;
            this.radius = radius;
        }
    },
}));
vi.mock('../../Client/Script/Commands.js', () => ({ ServerCommands : { getMarkerStats } }));
vi.mock('../../Client/Script/PlexClientState.js', () => ({ PlexClientState : { activeSection : () => 1 } }));
vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));
vi.mock('../../Client/Script/Tooltip.js', () => ({
    default : {
        clearStaleTooltips : vi.fn(),
        dismiss : vi.fn(),
        onScroll : vi.fn(),
        setTooltip : vi.fn(),
    },
}));

import { animateOpacity } from '../../Client/Script/AnimationHelpers.js';
import MarkerBreakdownChart from '../../Client/Script/MarkerBreakdownChart.js';
import Overlay from '../../Client/Script/Overlay.js';

/** @type {(() => Promise<void>)[]} Functions to complete each pending animation. */
let animations = [];

/** Let any pending microtasks run. */
const settle = () => new Promise(resolve => { setTimeout(resolve, 0); });

function startAnimation(_ele, _start, _end, _options, callback) {
    return new Promise(resolve => {
        animations.push(async () => { await callback?.(); resolve(); });
    });
}

async function finishAnimations() {
    while (animations.length > 0) {
        /** @type {() => Promise<void>} */
        const finish = animations.shift();
        await finish();
        await settle();
    }
}

describe('MarkerBreakdownChart', () => {
    beforeEach(() => {
        animations = [];
        charts.length = 0;
        animateOpacity.mockReset();
        animateOpacity.mockImplementation(startAnimation);
    });

    it.each([
        ['shows the chart', false],
        ['does not show the chart if the user cancels right before receiving the data', true],
    ])('%s', async (_, cancel) => {
        let sendResponse;
        getMarkerStats.mockReturnValue(new Promise(resolve => { sendResponse = resolve; }));
        const breakdown = MarkerBreakdownChart.GetBreakdown(document.createElement('button'));
        await settle();
        await finishAnimations();
        expect(Overlay.showing()).toBe(true);

        // Data comes back while the overlay is still fading out.
        if (cancel) Overlay.dismiss();
        sendResponse({ 0 : 1, 1 : 1 });
        await breakdown;
        await settle();
        await finishAnimations();

        expect(Overlay.showing()).toBe(!cancel);
        expect(!!document.getElementById('testChart')).toBe(!cancel);
    });

    /**
     * Request a breakdown whose response is controlled by the returned resolve/reject functions,
     * and wait for the loading overlay to be shown. */
    async function startRequest() {
        let resolve, reject;
        getMarkerStats.mockReturnValueOnce(new Promise((res, rej) => { resolve = res; reject = rej; }));
        const breakdown = MarkerBreakdownChart.GetBreakdown(document.createElement('button'));
        await settle();
        await finishAnimations();
        return { breakdown, resolve, reject };
    }

    it.each([
        ['succeeds', true],
        ['fails', false],
    ])('does not replace an unrelated overlay if a cancelled request later %s', async (_, succeed) => {
        const { breakdown, resolve, reject } = await startRequest();

        // The user cancels the breakdown, then opens a different dialog.
        Overlay.dismiss();
        await settle();
        await finishAnimations();
        const other = Overlay.show('Other dialog');
        await settle();
        await finishAnimations();
        await other;

        if (succeed) {
            resolve({ 0 : 1, 1 : 1 });
        } else {
            reject(new Error('Request failed'));
        }

        await breakdown;
        await settle();
        await finishAnimations();

        expect(Overlay.showing()).toBe(true);
        expect(document.getElementById('overlayMessage').textContent).toBe('Other dialog');
        expect(document.getElementById('testChart')).toBeNull();
        expect(charts.length).toBe(0);
    });

    it('ignores the response of an older request that finishes after a newer one', async () => {
        const first = await startRequest();
        const second = await startRequest();

        second.resolve({ 0 : 2 });
        await second.breakdown;
        await settle();
        await finishAnimations();
        expect(charts.length).toBe(1);

        first.resolve({ 0 : 1, 1 : 1 });
        await first.breakdown;
        await settle();
        await finishAnimations();
        expect(charts.length).toBe(1);
        expect(document.getElementById('testChart')).not.toBeNull();

        // The dropdown redraws the chart with the newer request's data, not the older one.
        document.getElementById('chartBreakdownType').dispatchEvent(new Event('change'));
        await settle();
        await finishAnimations();
        expect(charts.length).toBe(2);
        expect(charts[1].points).toEqual(charts[0].points);

        Overlay.dismiss();
        await settle();
        await finishAnimations();
    });

    describe('chart radius', () => {
        const { innerWidth, innerHeight } = window;
        afterEach(() => {
            window.innerWidth = innerWidth;
            window.innerHeight = innerHeight;
        });

        it.each([
            [1024, 768, 184],
            [1024, 400, 100],
            [1024, 360, 100],
            [60, 768, 100],
        ])('is positive for a %ix%i window', async (width, height, expected) => {
            window.innerWidth = width;
            window.innerHeight = height;
            const { breakdown, resolve } = await startRequest();
            resolve({ 0 : 1, 1 : 1 });
            await breakdown;
            await settle();
            await finishAnimations();

            expect(charts.length).toBe(1);
            expect(charts[0].radius).toBe(expected);

            Overlay.dismiss();
            await settle();
            await finishAnimations();
        });
    });
});
