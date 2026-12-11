import { beforeEach, describe, expect, it, vi } from 'vitest';

const getMarkerStats = vi.hoisted(() => vi.fn());

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({ animateOpacity : vi.fn() }));
vi.mock('../../Client/Script/Chart.js', () => ({
    getPieChart : () => {
        const chart = document.createElement('div');
        chart.id = 'testChart';
        return chart;
    },
    PieChartOptions : class {},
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
});
