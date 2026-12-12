import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** @type {{ element: Element, keyframes: any, options: any, finish: () => Promise<void> }[]} */
let animationRecords = [];
const originalAnimate = Element.prototype.animate;

let UISection;
let UISections;

/**
 * Replace Element.animate with a stub whose 'finish' event only fires when the test asks for it. */
function installAnimateMock() {
    animationRecords = [];
    Object.defineProperty(Element.prototype, 'animate', {
        configurable : true,
        writable : true,
        value : function(keyframes, options) {
            const listeners = new Map();
            const animation = {
                addEventListener(event, handler) {
                    listeners.set(event, handler);
                    return animation;
                },
            };

            animationRecords.push({
                element : this,
                keyframes : keyframes,
                options : options,
                finish : async () => { await listeners.get('finish')?.(); },
            });

            return animation;
        },
    });
}

async function loadResultSections() {
    vi.resetModules();
    document.body.innerHTML = `
        <input type="text" id="search">
        <div id="toplevellist"><div class="tabbableRow" tabindex="0"></div></div>
        <div id="seasonlist" class="hidden"></div>
        <div id="episodelist" class="hidden"></div>`;

    vi.doMock('../../Client/Script/PlexClientState.js', () => ({
        PlexClientState : { clearActiveShow : vi.fn() },
    }));

    const module = await import('../../Client/Script/ResultSections.js');
    module.ResultSections.CreateInstance();
    ({ UISection, UISections } = module);
}

function topLevel() {
    return document.getElementById('toplevellist');
}

describe('ResultSections', () => {
    beforeEach(async () => {
        installAnimateMock();
        await loadResultSections();
    });

    afterEach(() => {
        Object.defineProperty(Element.prototype, 'animate', {
            configurable : true,
            writable : true,
            value : originalAnimate,
        });
        vi.doUnmock('../../Client/Script/PlexClientState.js');
    });

    it('hides a section once its fade out finishes', async () => {
        const hidePromise = UISections.hideSections(UISection.MoviesOrShows);
        expect(UISections.sectionVisible(UISection.MoviesOrShows)).toBe(true);

        await animationRecords[0].finish();
        await hidePromise;
        expect(UISections.sectionVisible(UISection.MoviesOrShows)).toBe(false);
    });

    it('keeps a section visible if it is shown while a hide is in progress', async () => {
        const hidePromise = UISections.hideSections(UISection.MoviesOrShows);
        UISections.showSections(UISection.MoviesOrShows);

        await animationRecords[0].finish();
        await hidePromise;
        expect(UISections.sectionVisible(UISection.MoviesOrShows)).toBe(true);
        expect(topLevel().style.opacity).not.toBe('0');
    });

    it('keeps a section visible if it is cleared and shown while a hide is in progress', async () => {
        const hidePromise = UISections.hideSections(UISection.MoviesOrShows);
        UISections.clearAllSections();

        await animationRecords[0].finish();
        await hidePromise;
        expect(UISections.sectionVisible(UISection.MoviesOrShows)).toBe(true);
    });

    it('still hides a section if a later hide follows an interrupted one', async () => {
        const firstHide = UISections.hideSections(UISection.MoviesOrShows);
        UISections.showSections(UISection.MoviesOrShows);
        const secondHide = UISections.hideSections(UISection.MoviesOrShows);

        await animationRecords[0].finish();
        await firstHide;
        await animationRecords[1].finish();
        await secondHide;
        expect(UISections.sectionVisible(UISection.MoviesOrShows)).toBe(false);
    });
});
