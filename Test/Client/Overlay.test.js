import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animateOpacity : vi.fn(),
}));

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
import Overlay from '../../Client/Script/Overlay.js';

const container = () => document.getElementById('overlayContainer');
const closeButtonCount = () => document.querySelectorAll('.overlayCloseButton').length;

/** Create overlay content with something to focus. */
function content() {
    const div = document.createElement('div');
    div.appendChild(document.createElement('button'));
    return div;
}

/**
 * Build an overlay, mimicking how the bulk action overlays are shown by default.
 * @param {OverlayOptions} [options={}] */
async function buildOverlay(options={}) {
    await Overlay.build({ dismissible : true, closeButton : true, forceFullscreen : true, ...options }, content());

    // jsdom might not have a default computed opacity, so explicitly indicate that the overlay is fully visible.
    Overlay.get().style.opacity = '1';
    container().style.opacity = '1';
}

describe('Overlay inline replacement', () => {
    beforeEach(() => {
        animateOpacity.mockReset();
        animateOpacity.mockImplementation(async (_ele, _start, _end, _options, callback) => { await callback?.(); });
    });

    it('removes the close button when showing an undismissible overlay', async () => {
        await buildOverlay();
        expect(closeButtonCount()).toBe(1);

        await Overlay.show('Server is Paused.', 'Resume', () => {}, false /*dismissible*/);
        expect(document.getElementById('overlayMessage').textContent).toBe('Server is Paused.');
        expect(closeButtonCount()).toBe(0);
    });

    it('removes the close button before fading out the previous overlay', async () => {
        await buildOverlay();

        let finishFadeOut;
        animateOpacity.mockReturnValueOnce(new Promise(resolve => { finishFadeOut = resolve; }));
        const showing = Overlay.show('Server is Paused.', 'Resume', () => {}, false /*dismissible*/);

        expect(animateOpacity).toHaveBeenLastCalledWith(container(), 1, 0, 250);
        const countDuringFade = closeButtonCount();

        finishFadeOut();
        await showing;
        expect(countDuringFade).toBe(0);
    });

    it('does not accumulate close buttons', async () => {
        await buildOverlay();
        for (let i = 0; i < 3; ++i) {
            await Overlay.show('Failed to delete markers.');
            expect(closeButtonCount()).toBe(0);
            await buildOverlay();
            expect(closeButtonCount()).toBe(1);
        }
    });

    it.each([
        [{ forceFullscreen : true }, {}, ['darkerOverlay', 'defaultOverlay']],
        [{ forceFullscreen : true }, { centered : true, noborder : true }, ['centeredOverlay']],
        [{ centered : true }, { noborder : true }, ['defaultOverlay']],
        [{ noborder : true }, { centered : true }, ['centeredOverlay', 'darkerOverlay']],
        [{ centered : true }, { forceFullscreen : true }, ['darkerOverlay', 'fullOverlay']],
    ])('replaces the layout of %o with the layout of %o', async (oldOptions, newOptions, expected) => {
        await buildOverlay({ forceFullscreen : false, ...oldOptions });
        await buildOverlay({ forceFullscreen : false, ...newOptions });
        expect([...container().classList].sort()).toEqual(expected);
    });

    it('resets the layout if there is no transition', async () => {
        await buildOverlay();
        await buildOverlay({ forceFullscreen : false, noborder : true, delay : 0 });
        expect([...container().classList]).toEqual(['defaultOverlay']);
        expect(closeButtonCount()).toBe(1);
    });
});
