import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ extendedMarkerInfo : false }));

vi.mock('../../Client/Script/ClientSettings.js', () => ({
    ClientSettings : {
        showExtendedMarkerInfo : () => settings.extendedMarkerInfo,
    },
}));

vi.mock('../../Client/Script/ErrorHandling.js', async importOriginal => ({
    ...(await importOriginal()),
    errorResponseOverlay : vi.fn(),
}));

import { FilterSettings, SortConditions, SortOrder } from '../../Client/Script/FilterDialog.js';
import { MovieData, SectionType, ShowData } from '../../Shared/PlexTypes.js';
import { BulkActionType } from '../../Client/Script/BulkActionCommon.js';
import { errorResponseOverlay } from '../../Client/Script/ErrorHandling.js';
import { PlexClientStateManager } from '../../Client/Script/PlexClientState.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

const Shows = [
    { id : 1, title : 'The Lord of the Rings' },
    { id : 2, title : 'Attack on Titan', original_title : 'Shingeki no Kyojin' },
    { id : 3, title : 'Lord Jim' },
];

/** @type {PlexClientStateManager} */
let state;

/** Run a search, returning the titles of the matching shows. */
const search = query => {
    state.search(query);
    return state.getUnfilteredSearchResults().map(show => show.title);
};

/**
 * Replace the active state with a new one for the given library contents.
 * @param {number} sectionType
 * @param {(ShowData|MovieData)[]} items */
const loadSection = async (sectionType, items) => {
    vi.spyOn(ServerCommands, 'getSection').mockResolvedValue(items.map(item => ({ ...item })));
    state = new PlexClientStateManager();
    await state.setSection(1, sectionType);
};

beforeEach(async () => {
    settings.extendedMarkerInfo = false;
    vi.spyOn(ServerCommands, 'getSection').mockResolvedValue(Shows.map(show => ({ ...new ShowData(show) })));
    state = new PlexClientStateManager();
    await state.setSection(1, SectionType.TV);
});

describe('PlexClientState token search', () => {
    it('matches non-adjacent words in the title or original title', () => {
        expect(search('lord rings')).toEqual(['The Lord of the Rings']);
        expect(search('shingeki kyojin')).toEqual(['Attack on Titan']);
    });

    // The results of each search should only depend on the query, not what was searched for previously.
    it.each([
        ['the second word is only partially typed', 'lord r', 'lord rings', 'The Lord of the Rings'],
        ['a later word does not exist', 'lord rings zzz', 'lord rings', 'The Lord of the Rings'],
        ['two existing words are never used together', 'rings jim', 'lord rings', 'The Lord of the Rings'],
        ['a word is missing from the original title', 'shingeki k', 'shingeki kyojin', 'Attack on Titan'],
    ])('does not affect later searches when %s', (_description, failedQuery, query, expected) => {
        expect(search(failedQuery)).toEqual([]);
        expect(search(query)).toEqual([expected]);
    });
});

describe('PlexClientState regex search', () => {
    // A successful test() with a global or sticky regex leaves lastIndex past the match,
    // which shouldn't cause the next item to be tested from the middle of its title.
    it('matches every item when the regex has the global flag', async () => {
        await loadSection(SectionType.TV, [
            new ShowData({ id : 1, title : 'The Lord of the Rings' }),
            new ShowData({ id : 2, title : 'Lord Jim' }),
        ]);

        expect(search('/lord/gi').sort()).toEqual(['Lord Jim', 'The Lord of the Rings']);
    });

    it('matches every item when the regex has the sticky flag', async () => {
        await loadSection(SectionType.TV, [
            new ShowData({ id : 1, title : 'Lord Jim' }),
            new ShowData({ id : 2, title : 'Lord of War' }),
            new ShowData({ id : 3, title : 'The Lord of the Rings' }),
        ]);

        expect(search('/Lord/y').sort()).toEqual(['Lord Jim', 'Lord of War']);
    });

    it('matches every movie when a global regex matched the previous movie\'s year', async () => {
        await loadSection(SectionType.Movie, [
            new MovieData({ id : 1, title : 'Brazil', year : 1979 }),
            new MovieData({ id : 2, title : 'Alien', year : 1986 }),
        ]);

        expect(search('/^A|1979/g').sort()).toEqual(['Alien', 'Brazil']);
    });

    it('accepts modifiers in any order', async () => {
        await loadSection(SectionType.TV, [
            new ShowData({ id : 1, title : 'The Lord of the Rings' }),
            new ShowData({ id : 2, title : 'Lord Jim' }),
            new ShowData({ id : 3, title : 'Brazil' }),
        ]);

        expect(search('/LORD/ig').sort()).toEqual(['Lord Jim', 'The Lord of the Rings']);
        expect(search('/LORD/yi').sort()).toEqual(['Lord Jim']);
    });

    it('treats repeated modifiers or an invalid regex as a plain search', async () => {
        await loadSection(SectionType.TV, [
            new ShowData({ id : 1, title : 'Lord Jim' }),
        ]);

        expect(search('/lord/ii')).toEqual([]);
        expect(() => search('/lord(/')).not.toThrow();
        expect(search('/lord(/')).toEqual([]);
    });
});

describe('PlexClientState movie search', () => {
    beforeEach(async () => {
        await loadSection(SectionType.Movie, [
            new MovieData({ id : 1, title : 'Alien', year : 1979 }),
            new MovieData({ id : 2, title : 'Aliens', year : 1986 }),
            new MovieData({ id : 3, title : 'Apocalypse Now', year : 1979 }),
            new MovieData({ id : 4, title : 'Brazil', year : 1985 }),
        ]);
    });

    it('matches a regex against each movie\'s year, not the year in the query', () => {
        expect(search('/^Alien$|1979/').sort()).toEqual(['Alien', 'Apocalypse Now']);
        expect(search('/198[56]/').sort()).toEqual(['Aliens', 'Brazil']);
    });

    it('matches a plain year against each movie\'s year', () => {
        expect(search('1985')).toEqual(['Brazil']);
    });
});

describe('PlexClientState search result order', () => {
    it('puts prefix matches first and sorts the rest alphabetically when sort titles are empty', async () => {
        // Every movie contains 'an', but only 'Anchor' starts with it. 'Zebra Plan' has a sort title
        // that doesn't start with 'an', the others have no distinct sort title.
        const movies = [
            new MovieData({ id : 1, title : 'Banana' }),
            new MovieData({ id : 2, title : 'Zebra Plan', title_sort : 'Plan Zebra' }),
            new MovieData({ id : 3, title : 'Canal' }),
            new MovieData({ id : 4, title : 'Anchor' }),
            new MovieData({ id : 5, title : 'Fan' }),
            new MovieData({ id : 6, title : 'Dance' }),
        ];

        const expected = ['Anchor', 'Banana', 'Canal', 'Dance', 'Fan', 'Zebra Plan'];
        await loadSection(SectionType.Movie, movies);
        expect(search('an')).toEqual(expected);
        await loadSection(SectionType.Movie, movies.reverse());
        expect(search('an')).toEqual(expected);
    });

    it('sorts by ad marker count', async () => {
        settings.extendedMarkerInfo = true;
        const adKey = ads => ads << 24; // See MarkerBreakdown's AdShift
        await loadSection(SectionType.Movie, [
            new MovieData({ id : 1, title : 'Alpha', markerBreakdown : { [adKey(1)] : 1 } }),
            new MovieData({ id : 2, title : 'Bravo', markerBreakdown : { [adKey(3)] : 1 } }),
            new MovieData({ id : 3, title : 'Charlie', markerBreakdown : { 0 : 1 } }),
        ]);

        FilterSettings.sortBy = SortConditions.AdMarkerCount;
        FilterSettings.sortOrder = SortOrder.Descending;
        try {
            expect(search('')).toEqual(['Bravo', 'Alpha', 'Charlie']);
        } finally {
            FilterSettings.resetSort();
        }
    });
});

describe('PlexClientState bulk action updates without an active season', () => {
    const changedMarkers = { 1 : { 10 : {} } };

    /** Make the first show active, with the given show row notifyBulkAction implementation. */
    const setActiveShow = notifyBulkAction => {
        const show = state.getUnfilteredSearchResults()[0] ?? { metadataId : 1 };
        expect(state.setActiveShow({ show : () => show, notifyBulkAction : notifyBulkAction })).toBe(true);
    };

    it('does not refresh the show after a shift', async () => {
        const notifyBulkAction = vi.fn(async () => {});
        setActiveShow(notifyBulkAction);
        await state.notifyBulkActionChange(changedMarkers, BulkActionType.Shift);
        expect(notifyBulkAction).not.toHaveBeenCalled();
    });

    it('waits for the show to refresh after adding markers', async () => {
        let finishRefresh;
        const notifyBulkAction = vi.fn(() => new Promise(resolve => { finishRefresh = resolve; }));
        setActiveShow(notifyBulkAction);

        let done = false;
        const update = state.notifyBulkActionChange(changedMarkers, BulkActionType.Add).then(() => { done = true; });
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(notifyBulkAction).toHaveBeenCalledTimes(1);
        expect(done).toBe(false);

        finishRefresh();
        await update;
        expect(done).toBe(true);
    });
});

describe('PlexClientState overlapping section changes', () => {
    const Movies = [
        new MovieData({ id : 10, title : 'Alien', year : 1979 }),
        new MovieData({ id : 11, title : 'Brazil', year : 1985 }),
    ];

    /**
     * Mock getSection so the first request for section 2 (movies) only returns once the returned
     * callback is invoked. Later requests, and requests for section 3 (shows), return immediately. */
    const delayMovieSection = () => {
        let finishMovies;
        const movies = () => Movies.map(movie => ({ ...movie }));
        vi.spyOn(ServerCommands, 'getSection').mockClear().mockImplementation(sectionId => {
            if (sectionId !== 2) {
                return Promise.resolve(Shows.map(show => ({ ...new ShowData(show) })));
            }

            if (finishMovies) {
                return Promise.resolve(movies());
            }

            return new Promise(resolve => { finishMovies = () => resolve(movies()); });
        });

        state = new PlexClientStateManager();
        return () => finishMovies();
    };

    const allShows = ['Attack on Titan', 'Lord Jim', 'The Lord of the Rings'];

    it('does not store a slow library\'s items under the newer library', async () => {
        const finishMovies = delayMovieSection();
        const slowLoad = state.setSection(2, SectionType.Movie);
        await state.setSection(3, SectionType.TV);
        expect(search('').sort()).toEqual(allShows);

        finishMovies();
        await slowLoad;
        expect(state.activeSection()).toBe(3);
        expect(search('').sort()).toEqual(allShows);

        // The slow library's items should be cached under its own section.
        await state.setSection(2, SectionType.Movie);
        expect(ServerCommands.getSection).toHaveBeenCalledTimes(2);
        expect(search('')).toEqual(['Alien', 'Brazil']);
        expect(state.getUnfilteredSearchResults().every(item => item instanceof MovieData)).toBe(true);
    });

    it('does not store a slow library\'s items under the placeholder section', async () => {
        const finishMovies = delayMovieSection();
        const slowLoad = state.setSection(2, SectionType.Movie);
        await state.setSection(-1, -1);

        finishMovies();
        await slowLoad;
        expect(state.activeSection()).toBe(-1);

        await state.setSection(2, SectionType.Movie);
        expect(ServerCommands.getSection).toHaveBeenCalledTimes(1);
        expect(search('')).toEqual(['Alien', 'Brazil']);
    });

    it('returns no results instead of throwing when no library is loaded', async () => {
        await state.setSection(-1, -1);
        expect(() => state.search('lord')).not.toThrow();
        expect(state.getUnfilteredSearchResults()).toEqual([]);
    });

    it('returns no results instead of throwing when the library failed to load', async () => {
        vi.mocked(errorResponseOverlay).mockClear();
        vi.spyOn(ServerCommands, 'getSection').mockRejectedValue(new Error('load failed'));
        state = new PlexClientStateManager();
        await state.setSection(1, SectionType.TV);
        expect(errorResponseOverlay).toHaveBeenCalledTimes(1);
        expect(search('lord')).toEqual([]);
    });

    it('does not show an error for a library that failed to load after another was selected', async () => {
        vi.mocked(errorResponseOverlay).mockClear();
        const movieLoad = Promise.withResolvers();
        const shows = Shows.map(show => ({ ...new ShowData(show) }));
        vi.spyOn(ServerCommands, 'getSection').mockImplementation(
            sectionId => (sectionId === 2 ? movieLoad.promise : Promise.resolve(shows)));
        state = new PlexClientStateManager();

        const slowLoad = state.setSection(2, SectionType.Movie);
        await state.setSection(3, SectionType.TV);
        movieLoad.reject(new Error('load failed'));
        await slowLoad;
        expect(errorResponseOverlay).not.toHaveBeenCalled();
        expect(search('').sort()).toEqual(allShows);
    });
});
