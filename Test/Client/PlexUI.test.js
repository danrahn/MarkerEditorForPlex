import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SectionType = { Movie : 1, TV : 2 };

let PlexUIManager;
let state;
let sectionList;
let clearAllSectionsSpy;

function setupDom() {
    document.body.innerHTML = `
        <select id="libraries"></select>
        <input type="text" id="search">
        <div id="container"><div id="moviesOrShows"></div></div>`;
    sectionList = document.getElementById('moviesOrShows');
}

function movie(id, filtered=false) {
    return { metadataId : id, filtered : filtered, markerBreakdown : () => ({ filtered }) };
}

async function loadPlexUIModule() {
    vi.resetModules();
    setupDom();
    state = {
        sectionType : SectionType.Movie,
        results : [],
        activeRows : [],
        hasFilter : false,
    };

    clearAllSectionsSpy = vi.fn(() => { sectionList.innerHTML = ''; });

    vi.doMock('../../Client/Script/Common.js', () => ({
        clickOnEnterCallback : vi.fn(),
    }));
    vi.doMock('../../Client/Script/ClientSettings.js', () => ({
        ClientSettings : {
            lastSection : () => -1,
            setLastSection : vi.fn(),
            showExtendedMarkerInfo : () => false,
        },
    }));
    vi.doMock('../../Client/Script/Overlay.js', () => ({
        default : { show : vi.fn() },
    }));
    vi.doMock('../../Client/Script/PurgedMarkerManager.js', () => ({
        PurgedMarkers : { findPurgedMarkers : vi.fn(), invalidateSection : vi.fn() },
    }));
    vi.doMock('../../Client/Script/FilterDialog.js', () => ({
        FilterSettings : {
            hasFilter : () => state.hasFilter,
            shouldFilter : breakdown => breakdown.filtered,
            sortBy : 0,
            sortOrder : 0,
        },
        SortConditions : { Alphabetical : 0 },
        SortOrder : { Ascending : 0 },
    }));
    vi.doMock('../../Client/Script/PlexClientState.js', () => ({
        PlexClientState : {
            activeSectionType : () => state.sectionType,
            clearActiveShow : vi.fn(),
            getActiveSearchRows : () => state.activeRows,
            getUnfilteredSearchResults : () => state.results,
            onFilterApplied : vi.fn(),
            search : vi.fn(),
            setActiveSearchRows : vi.fn(rows => { state.activeRows = rows; }),
            setSection : vi.fn(),
        },
    }));
    vi.doMock('../../Client/Script/ResultSections.js', () => ({
        UISection : { MoviesOrShows : 1, Seasons : 2, Episodes : 4 },
        UISections : {
            clearAllSections : clearAllSectionsSpy,
            clearAndShowSections : vi.fn(() => { sectionList.innerHTML = ''; }),
            clearSections : vi.fn(() => { sectionList.innerHTML = ''; }),
            getSection : () => sectionList,
            sectionVisible : () => true,
        },
    }));
    vi.doMock('ResultRow', () => {
        class FakeRow {
            #html;
            constructor(item) {
                this.item = item;
            }

            buildRow() {
                this.#html = document.createElement('div');
                this.#html.className = 'resultHolder';
                const inner = document.createElement('div');
                inner.className = 'baseItemResult tabbableRow';
                inner.tabIndex = 0;
                inner.dataset.id = String(this.item.metadataId);
                this.#html.appendChild(inner);
                return this.#html;
            }

            html() { return this.#html; }
            focus() { this.#html.querySelector('.tabbableRow').focus(); }
        }

        return {
            MovieResultRow : class extends FakeRow {},
            ShowResultRow : class extends FakeRow {},
            SectionOptionsResultRow : class {
                buildRow() {
                    const row = document.createElement('div');
                    row.className = 'sectionOptionsResultRow';
                    return row;
                }

                updatePurgeDisplay() {}
            },
            ResultRow : {
                NoResultsBecauseOfFilterRow : () => {
                    const row = document.createElement('div');
                    row.className = 'noResultsBecauseOfFilter';
                    return row;
                },
            },
        };
    });

    ({ PlexUIManager } = await import('../../Client/Script/PlexUI.js'));
}

function searchBox() {
    return document.getElementById('search');
}

function typeKey(key, value) {
    if (value !== undefined) {
        searchBox().value = value;
    }

    searchBox().dispatchEvent(new KeyboardEvent('keyup', { key : key, bubbles : true }));
}

async function getClientState() {
    return (await import('../../Client/Script/PlexClientState.js')).PlexClientState;
}

describe('PlexUI', () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        await loadPlexUIModule();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('does not cancel a pending search when a modifier key is released', async () => {
        new PlexUIManager();
        const clientState = await getClientState();

        typeKey('A', 'A');
        typeKey('Shift');
        vi.advanceTimersByTime(300);

        expect(clientState.search).toHaveBeenCalledWith('A');
    });

    it('runs the same search again after the search box was cleared', async () => {
        new PlexUIManager();
        const clientState = await getClientState();

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);
        expect(clientState.search).toHaveBeenCalledTimes(1);

        typeKey('Backspace', '');
        expect(sectionList.querySelector('.noSearchRow')).not.toBeNull();

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);
        expect(clientState.search).toHaveBeenCalledTimes(2);
    });

    it('does not rebuild the landing page on every keyup in an empty search box', () => {
        new PlexUIManager();

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);

        typeKey('Backspace', '');
        expect(clearAllSectionsSpy).toHaveBeenCalledTimes(2);
        const landingRow = sectionList.querySelector('.noSearchRow');

        typeKey('Backspace');
        typeKey('ArrowLeft');
        expect(clearAllSectionsSpy).toHaveBeenCalledTimes(2);
        expect(sectionList.querySelector('.noSearchRow')).toBe(landingRow);
    });

    it('still loads all items from the landing row after the search box was cleared', async () => {
        new PlexUIManager();
        const clientState = await getClientState();
        state.results = [movie(1)];

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);
        typeKey('Backspace', '');

        sectionList.querySelector('.noSearchRow').click();
        expect(clientState.search).toHaveBeenLastCalledWith('');
        expect(document.activeElement.dataset.id).toBe('1');
    });

    it('still applies a new filter from the landing page after the search box was cleared', async () => {
        const ui = new PlexUIManager();
        const clientState = await getClientState();

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);
        typeKey('Backspace', '');

        state.hasFilter = true;
        ui.onFilterApplied();
        expect(clientState.search).toHaveBeenCalledTimes(2);
        expect(clientState.search).toHaveBeenLastCalledWith('');
    });

    it('does not throw when clicking the landing row and every item is filtered out', () => {
        const ui = new PlexUIManager();
        state.results = [movie(1, true), movie(2, true)];
        ui.onSettingsApplied(true);

        const errors = [];
        const onError = e => { errors.push(e.error); e.preventDefault(); };

        window.addEventListener('error', onError);
        try {
            sectionList.querySelector('.noSearchRow').click();
        } finally {
            window.removeEventListener('error', onError);
        }

        expect(errors).toEqual([]);
        expect(sectionList.querySelector('.noResultsBecauseOfFilter')).not.toBeNull();
    });

    it.each([SectionType.Movie, SectionType.TV])('clears active search rows when a search has no results (type %i)', async type => {
        new PlexUIManager();
        const clientState = await getClientState();
        state.sectionType = type;
        state.results = [movie(1)];

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);
        expect(state.activeRows.length).toBe(1);

        state.results = [];
        typeKey('d', 'abcd');
        vi.advanceTimersByTime(300);
        expect(clientState.search).toHaveBeenCalledTimes(2);
        expect(state.activeRows).toEqual([]);
    });

    it('focuses the first newly loaded movie after loading more results', () => {
        new PlexUIManager();
        state.results = Array.from({ length : 260 }, (_, i) => movie(i + 1));

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);

        const rows = sectionList.querySelectorAll('.tabbableRow');
        const loadMore = rows[rows.length - 1];
        expect(loadMore.textContent).toContain('click here to load up to 10 more');

        loadMore.click();
        expect(sectionList.querySelectorAll('.baseItemResult').length).toBe(260);
        expect(document.activeElement.dataset.id).toBe('251');
    });

    it('does not throw when loading more results adds no new rows', () => {
        new PlexUIManager();
        state.results = [...Array.from({ length : 250 }, (_, i) => movie(i + 1)), movie(251, true)];

        typeKey('c', 'abc');
        vi.advanceTimersByTime(300);

        const rows = sectionList.querySelectorAll('.tabbableRow');
        const loadMore = rows[rows.length - 1];
        loadMore.focus();

        const errors = [];
        const onError = e => { errors.push(e.error); e.preventDefault(); };

        window.addEventListener('error', onError);
        try {
            loadMore.click();
        } finally {
            window.removeEventListener('error', onError);
        }

        expect(errors).toEqual([]);
        expect(sectionList.querySelectorAll('.baseItemResult').length).toBe(250);
        expect(document.activeElement.dataset?.id).not.toBe('1');
    });
});

describe('PlexUI overlapping library changes', () => {
    /** @type {{[section: number]: () => void}} */
    let finishLoad;
    let clientState;
    let clientSettings;
    const dropdown = () => document.getElementById('libraries');
    const container = () => document.getElementById('container');

    /** Select the given library, as if the user picked it from the dropdown. */
    const selectLibrary = value => {
        dropdown().value = String(value);
        dropdown().dispatchEvent(new Event('change'));
    };

    /** Mock for PlexClientState.setSection where library 1 is slow, and everything else returns immediately. */
    const setSection = section => {
        if (section !== 1) {
            return Promise.resolve();
        }

        return new Promise(resolve => { finishLoad[section] = resolve; });
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        await loadPlexUIModule();
        finishLoad = {};
        clientState = await getClientState();
        clientSettings = (await import('../../Client/Script/ClientSettings.js')).ClientSettings;
        clientState.setSection.mockImplementation(setSection);

        const ui = new PlexUIManager();
        ui.init([
            { id : 1, name : 'Slow', type : SectionType.Movie },
            { id : 2, name : 'Fast', type : SectionType.Movie },
        ]);

        searchBox().value = 'abc';
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('ignores a slow library that finishes after another library was selected', async () => {
        selectLibrary(1);
        selectLibrary(2);
        await vi.advanceTimersByTimeAsync(0);
        expect(clientSettings.setLastSection).toHaveBeenCalledWith(2);
        expect(clientState.search).toHaveBeenCalledTimes(1);

        finishLoad[1]();
        await vi.advanceTimersByTimeAsync(0);
        expect(clientSettings.setLastSection).toHaveBeenCalledTimes(1);
        expect(clientSettings.setLastSection).not.toHaveBeenCalledWith(1);
        expect(clientState.search).toHaveBeenCalledTimes(1);
    });

    it('ignores a slow library that finishes after the placeholder was selected', async () => {
        searchBox().value = '';
        selectLibrary(1);
        selectLibrary(-1);
        await vi.advanceTimersByTimeAsync(0);
        const clearCount = clearAllSectionsSpy.mock.calls.length;

        finishLoad[1]();
        await vi.advanceTimersByTimeAsync(0);
        expect(clientSettings.setLastSection).not.toHaveBeenCalled();
        expect(container().classList.contains('hidden')).toBe(true);
        expect(clearAllSectionsSpy).toHaveBeenCalledTimes(clearCount);
        expect(clientState.search).not.toHaveBeenCalled();
    });

    it('does not search when the placeholder is selected with text in the search box', async () => {
        selectLibrary(2);
        await vi.advanceTimersByTimeAsync(0);
        expect(clientState.search).toHaveBeenCalledTimes(1);

        selectLibrary(-1);
        await vi.advanceTimersByTimeAsync(0);
        expect(clientState.search).toHaveBeenCalledTimes(1);
        expect(container().classList.contains('hidden')).toBe(true);
        expect(clientSettings.setLastSection).toHaveBeenCalledTimes(1);
    });

    it('asks for fresh purges every time a library is loaded', async () => {
        const purges = (await import('../../Client/Script/PurgedMarkerManager.js')).PurgedMarkers;
        selectLibrary(1);
        selectLibrary(2);
        await vi.advanceTimersByTimeAsync(0);
        expect(purges.invalidateSection.mock.calls).toEqual([[2]]);

        // Libraries that were replaced by another one before they finished loading are ignored.
        finishLoad[1]();
        await vi.advanceTimersByTimeAsync(0);
        expect(purges.invalidateSection.mock.calls).toEqual([[2]]);

        // Going back to a library should look for changes again.
        selectLibrary(-1);
        selectLibrary(2);
        await vi.advanceTimersByTimeAsync(0);
        expect(purges.invalidateSection.mock.calls).toEqual([[2], [2]]);
    });
});

describe('PlexUI global shortcuts', () => {
    beforeEach(async () => {
        await loadPlexUIModule();
        // jsdom has no layout, so pretend the search box is visible.
        Object.defineProperty(searchBox(), 'offsetParent', { get : () => document.body });
        new PlexUIManager();
    });

    /**
     * Add the given element to the page, focus it, and press '/' in it.
     * @param {HTMLElement} element */
    function slashIn(element) {
        document.body.appendChild(element);
        element.focus();
        element.dispatchEvent(new KeyboardEvent('keyup', { key : '/', bubbles : true }));
        return element;
    }

    /** @param {string} type */
    function input(type) {
        const element = document.createElement('input');
        element.type = type;
        return element;
    }

    it('focuses the search box when pressing / outside of an input', () => {
        const button = slashIn(document.createElement('button'));
        expect(document.activeElement).not.toBe(button);
        expect(document.activeElement).toBe(searchBox());
    });

    it('focuses the search box when pressing / on a checkbox', () => {
        slashIn(input('checkbox'));
        expect(document.activeElement).toBe(searchBox());
    });

    for (const type of ['text', 'password', 'number', 'search', 'url']) {
        it(`does not steal focus from a ${type} input when typing /`, () => {
            const element = slashIn(input(type));
            expect(document.activeElement).toBe(element);
        });
    }

    it('does not steal focus from a textarea or select when typing /', () => {
        for (const tag of ['textarea', 'select']) {
            const element = slashIn(document.createElement(tag));
            expect(document.activeElement).toBe(element);
        }
    });

    it('does not steal focus from a contentEditable element when typing /', () => {
        const element = document.createElement('div');
        element.contentEditable = 'true';
        element.tabIndex = 0;
        // jsdom doesn't implement isContentEditable.
        Object.defineProperty(element, 'isContentEditable', { get : () => true });
        slashIn(element);
        expect(document.activeElement).toBe(element);
    });
});
