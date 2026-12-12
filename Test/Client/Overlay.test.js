import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('Overlay dismissal', () => {
    /** @type {{ ele: HTMLElement, finish: () => Promise<void> }[]} Animations that haven't completed. */
    let animations = [];

    /** Let any pending microtasks run. */
    const settle = () => new Promise(resolve => { setTimeout(resolve, 0); });

    /**
     * Complete all pending animations on the given element.
     * @param {HTMLElement} ele */
    async function finishAnimations(ele) {
        const finished = animations.filter(a => a.ele === ele);
        expect(finished).not.toHaveLength(0);
        animations = animations.filter(a => a.ele !== ele);
        for (const animation of finished) {
            await animation.finish();
        }

        await settle();
    }

    /** Complete all pending animations, including any that are started as a result of completing another. */
    async function finishAllAnimations() {
        while (animations.length > 0) {
            await finishAnimations(animations[0].ele);
        }
    }

    /**
     * Adjust the opacity of the current overlay, since we're mocking out the animations that would usually do so.
     * @param {number} opacity */
    function setOpacity(opacity) {
        Overlay.get().style.opacity = opacity;
        container().style.opacity = 1;
    }

    /**
     * Start building an overlay, without waiting for it to be displayed.
     * @param {string} name Name of the overlay. Used as the content's class, and to find its focusBack element.
     * @param {OverlayOptions} [options={}]
     * @returns The overlay's dismiss callback. */
    function startBuild(name, options={}) {
        const onDismiss = vi.fn();
        const focusBack = document.createElement('button');
        focusBack.id = `${name}FocusBack`;
        document.body.appendChild(focusBack);

        const children = content();
        children.className = name;
        Overlay.build({ dismissible : true, focusBack : focusBack, onDismiss : onDismiss, ...options }, children);
        return onDismiss;
    }

    /**
     * Display an overlay, waiting for all animations to complete.
     * @param {string} name
     * @param {OverlayOptions} [options]
     * @returns The overlay's dismiss callback. */
    async function showOverlay(name, options) {
        const onDismiss = startBuild(name, options);
        await settle();
        await finishAllAnimations();
        setOpacity(1);
        return onDismiss;
    }

    /**
     * Verify that the given overlay (and only the given overlay) is displayed.
     * @param {string} name */
    function verifyShowing(name) {
        expect(document.querySelectorAll('#mainOverlay')).toHaveLength(1);
        expect([...container().children].map(child => child.className)).toEqual([name]);
        expect(Overlay.showing()).toBe(true);
    }

    const pressEscape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key : 'Escape' }));

    beforeEach(() => {
        animations = [];
        animateOpacity.mockReset();
        animateOpacity.mockImplementation((ele, _start, _end, _options, callback) => new Promise(resolve => {
            animations.push({ ele : ele, finish : async () => { await callback?.(); resolve(); } });
        }));
    });

    // Overlay state is static, so don't let it bleed into other tests.
    afterEach(async () => {
        await finishAllAnimations();
        if (Overlay.get()) {
            Overlay.dismiss();
            await finishAllAnimations();
        }
    });

    it('removes the overlay once it fades out', async () => {
        const onDismiss = await showOverlay('old');
        verifyShowing('old');

        Overlay.dismiss();
        expect(onDismiss).toHaveBeenCalledOnce();
        expect(document.activeElement.id).toBe('oldFocusBack');
        expect(Overlay.get()).not.toBeNull();
        expect(Overlay.showing()).toBe(false);

        await finishAllAnimations();
        expect(Overlay.get()).toBeNull();
    });

    it.each([
        ['as it starts', 1, {}],
        ['as it starts (no delay)', 1, { delay : 0 }],
        ['partway through', 0.5, {}],
        ['partway through (no delay)', 0.5, { delay : 0 }],
        ['partway through (undismissible)', 0.5, { dismissible : false }],
    ])('keeps an overlay built while another is fading out - %s', async (_, opacity, options) => {
        const onOldDismiss = await showOverlay('old');
        Overlay.dismiss();
        setOpacity(opacity);

        const onNewDismiss = startBuild('new', options);
        await settle();
        await finishAllAnimations();

        verifyShowing('new');
        expect(Overlay.get().getAttribute('data-dismissible')).toBe(options.dismissible === false ? '0' : '1');
        expect(onOldDismiss).toHaveBeenCalledOnce();
        expect(onNewDismiss).not.toHaveBeenCalled();

        // The new overlay's callback/focus shouldn't leak into an unrelated overlay.
        Overlay.dismiss();
        expect(onNewDismiss).toHaveBeenCalledOnce();
        expect(document.activeElement.id).toBe('newFocusBack');
        await finishAllAnimations();
        expect(Overlay.get()).toBeNull();

        await showOverlay('unrelated');
        Overlay.dismiss();
        expect(document.activeElement.id).toBe('unrelatedFocusBack');
        expect(onOldDismiss).toHaveBeenCalledOnce();
        expect(onNewDismiss).toHaveBeenCalledOnce();
    });

    it.each([
        ['the replaced content fades out first', () => container()],
        ['the dismissed overlay fades out first', () => Overlay.get()],
    ])('keeps a replacement when the old overlay is dismissed mid-transition - %s', async (_, getFirst) => {
        const onOldDismiss = await showOverlay('old');
        const onNewDismiss = startBuild('new');
        await settle();
        verifyShowing('old');

        pressEscape();
        expect(onOldDismiss).toHaveBeenCalledOnce();
        expect(document.activeElement.id).toBe('oldFocusBack');

        await finishAnimations(getFirst());
        await finishAllAnimations();

        verifyShowing('new');
        expect(onNewDismiss).not.toHaveBeenCalled();

        // The new overlay should be fully functional
        pressEscape();
        expect(onNewDismiss).toHaveBeenCalledOnce();
        expect(document.activeElement.id).toBe('newFocusBack');
        await finishAllAnimations();
        expect(Overlay.get()).toBeNull();
    });

    it('keeps a replacement when the old overlay is dismissed in the same tick', async () => {
        await showOverlay('old');
        const onNewDismiss = startBuild('new', { delay : 0 });
        Overlay.dismiss();
        await settle();
        await finishAllAnimations();

        verifyShowing('new');
        expect(onNewDismiss).not.toHaveBeenCalled();
    });

    it('dismisses the new overlay if it already replaced the old one', async () => {
        await showOverlay('old');
        const onNewDismiss = startBuild('new');
        await settle();
        await finishAnimations(container());
        verifyShowing('new');

        Overlay.dismiss();
        expect(onNewDismiss).toHaveBeenCalledOnce();
        await finishAllAnimations();
        expect(Overlay.get()).toBeNull();
    });

    it('can dismiss the new overlay while the old one is still fading out', async () => {
        await showOverlay('first');
        Overlay.dismiss();
        const firstOverlay = Overlay.get();

        const onSecondDismiss = startBuild('second');
        await settle();
        verifyShowing('second');
        pressEscape();
        expect(onSecondDismiss).toHaveBeenCalledOnce();
        const secondOverlay = Overlay.get();
        expect(secondOverlay).not.toBe(firstOverlay);

        // The first dismissal completing shouldn't cause us to forget about the second.
        await finishAnimations(firstOverlay);
        startBuild('third');
        await settle();
        await finishAnimations(secondOverlay);
        verifyShowing('third');
    });

    it('displays the last of multiple overlays built while another is fading out', async () => {
        await showOverlay('old');
        Overlay.dismiss();
        startBuild('second');
        startBuild('third');
        await settle();
        await finishAllAnimations();
        verifyShowing('third');
    });

    it('displays the last of multiple overlays waiting for another to be built', async () => {
        await showOverlay('old');
        startBuild('second');
        startBuild('third');
        startBuild('fourth', { delay : 0 });
        await settle();

        // 'second' holds the lock while fading out the old content. Once it's done, 'third' should keep 'fourth'
        // waiting until it's done replacing 'second', instead of both of them replacing it at the same time.
        await finishAllAnimations();
        verifyShowing('fourth');
    });

    it.each([
        ['dismissed then built', false],
        ['built then dismissed', true],
    ])('can dismiss an overlay with Escape when another is %s in the same tick', async (_, buildFirst) => {
        await showOverlay('old');
        let onNewDismiss;
        if (buildFirst) {
            onNewDismiss = startBuild('new');
            Overlay.dismiss();
        } else {
            Overlay.dismiss();
            onNewDismiss = startBuild('new');
        }

        await settle();
        await finishAllAnimations();
        verifyShowing('new');

        pressEscape();
        expect(onNewDismiss).toHaveBeenCalledOnce();
        await finishAllAnimations();
        expect(Overlay.get()).toBeNull();
    });

    it('can dismiss an overlay with Escape when it is opened by a dismiss callback', async () => {
        let onNewDismiss;
        await showOverlay('old', { onDismiss : () => { onNewDismiss = startBuild('new'); } });
        Overlay.dismiss();
        await settle();
        await finishAllAnimations();
        verifyShowing('new');

        pressEscape();
        expect(onNewDismiss).toHaveBeenCalledOnce();
        await finishAllAnimations();
        expect(Overlay.get()).toBeNull();
    });

    it('keeps an overlay opened by a dismiss callback', async () => {
        await showOverlay('old', { onDismiss : () => startBuild('new') });
        Overlay.dismiss();
        await settle();
        await finishAllAnimations();
        verifyShowing('new');
    });

    it('keeps an overlay opened by a dismiss callback that waits for the dismissal', async () => {
        const onDismiss = async () => {
            await Overlay.waitForDismiss();
            startBuild('new');
        };

        await showOverlay('old', { onDismiss });
        Overlay.dismiss();
        await settle();
        expect(container().firstChild.className).toBe('old');

        await finishAllAnimations();
        verifyShowing('new');
    });

    it('resumes a dismiss callback waiting for the dismissal if another overlay is shown first', async () => {
        const onDismiss = async () => {
            await Overlay.waitForDismiss();
            startBuild('callback');
        };

        await showOverlay('old', { onDismiss });
        Overlay.dismiss();
        const oldOverlay = Overlay.get();
        startBuild('other');
        await settle();
        verifyShowing('other');

        await finishAnimations(oldOverlay);
        await finishAllAnimations();
        verifyShowing('callback');
    });
});

describe('Overlay setup', () => {
    /**
     * Resolve with the given promise's result, or reject if it doesn't settle in time.
     * @param {Promise<any>} promise */
    const withTimeout = promise => Promise.race([
        promise,
        new Promise((_, reject) => { setTimeout(() => reject(new Error('Timed out')), 500); }),
    ]);

    /** @param {string} text */
    function textContent(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div;
    }

    beforeEach(() => {
        animateOpacity.mockReset();
        animateOpacity.mockImplementation(async (_ele, _start, _end, _options, callback) => { await callback?.(); });
    });

    afterEach(async () => {
        if (Overlay.get()) {
            await Overlay.dismiss();
        }
    });

    it('builds an overlay without any focusable elements', async () => {
        await expect(withTimeout(Overlay.build({ dismissible : false, delay : 0 }, textContent('Loading...'))))
            .resolves.toBeUndefined();
        expect(Overlay.showing()).toBe(true);

        // The overlay lock must have been released, so another overlay can replace this one.
        await withTimeout(Overlay.build({ dismissible : true, delay : 0 }, textContent('Second')));
        expect(container().textContent).toBe('Second');
    });

    it('replaces overlay content with plain text and no close button', async () => {
        await Overlay.build({ dismissible : false, delay : 0 }, textContent('Before'));
        expect(() => Overlay.replace('After')).not.toThrow();
        expect(container().textContent).toBe('After');
    });

    const closeButtonCases = [];
    for (const forceFullscreen of [false, true]) {
        for (const dismissible of [false, true]) {
            for (const closeButton of [false, true]) {
                const expected = (closeButton || (forceFullscreen && dismissible)) ? 1 : 0;
                closeButtonCases.push({ forceFullscreen, dismissible, closeButton, expected });
            }
        }
    }

    it.each(closeButtonCases)(
        'adds the expected number of close buttons (fullscreen=$forceFullscreen, dismissible=$dismissible, closeButton=$closeButton)',
        async ({ forceFullscreen, dismissible, closeButton, expected }) => {
            const options = {
                dismissible : dismissible,
                closeButton : closeButton,
                forceFullscreen : forceFullscreen,
                delay : 0,
            };

            await Overlay.build(options, content());
            expect(closeButtonCount()).toBe(expected);
        });
});
