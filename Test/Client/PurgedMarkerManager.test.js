import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    clientState : {
        section : 1,
        sectionType : 2, // SectionType.TV
    },
    serverCommands : {
        allPurges : vi.fn(),
        ignorePurge : vi.fn(),
        purgeCheck : vi.fn(),
        restorePurge : vi.fn(),
    },
    overlay : {
        build : vi.fn((_options, container) => {
            document.body.innerHTML = '';
            document.body.appendChild(container);
        }),
        dismiss : vi.fn(),
        setFocusBackElement : vi.fn(),
    },
    errorResponseOverlay : vi.fn(),
    // Invoke the completion callback immediately so failure paths reset the row synchronously.
    flashBackground : vi.fn((_ele, _color, _duration, callback) => { callback?.(); return Promise.resolve(); }),
    notifyPurgeChange : vi.fn(() => Promise.resolve()),
}));

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animateOpacity : vi.fn(),
    flashBackground : mocks.flashBackground,
    slideUp : vi.fn(),
}));

vi.mock('../../Client/Script/ClientSettings.js', () => ({
    ClientSettings : {
        useThumbnails : () => false,
    },
}));

vi.mock('../../Client/Script/Commands.js', () => ({ ServerCommands : mocks.serverCommands }));

vi.mock('../../Client/Script/ErrorHandling.js', () => ({
    errorMessage : vi.fn(),
    errorResponseOverlay : mocks.errorResponseOverlay,
}));

vi.mock('../../Client/Script/Overlay.js', () => ({ default : mocks.overlay }));

vi.mock('../../Client/Script/PlexClientState.js', () => ({
    PlexClientState : {
        activeSection : () => mocks.clientState.section,
        activeSectionType : () => mocks.clientState.sectionType,
        notifyPurgeChange : mocks.notifyPurgeChange,
        setInBulkOperation : vi.fn(),
    },
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : (icon) => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('data-icon', icon);
        return svg;
    },
}));

vi.mock('../../Client/Script/Tooltip.js', () => ({
    default : {
        removeTooltip : vi.fn(),
        setTooltip : vi.fn(),
    },
    TooltipTextSize : { Smaller : 0, Regular : 1, Larger : 2 },
}));

// Only TableElements is needed, and the full MarkerTable index pulls in far more than this test cares about.
vi.mock('MarkerTable', async () => await import('../../Client/Script/MarkerTable/TableElements.js'));

const TV = 2;
const Movie = 1;

/** @type {import('../../Client/Script/PurgedMarkerManager.js').PurgedMarkerManager} */
let PurgedMarkerManager;
/** @type {import('../../Client/Script/PurgedMarkerManager.js').PurgedMarkerManager} */
let PurgedMarkers;

async function loadManager() {
    vi.resetModules();
    const module = await import('../../Client/Script/PurgedMarkerManager.js');
    PurgedMarkerManager = module.PurgedMarkerManager;
    PurgedMarkerManager.CreateInstance(false);
    PurgedMarkers = (await import('../../Client/Script/PurgedMarkerManager.js')).PurgedMarkers;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

/**
 * Hold the next flashBackground animation until the returned function is called.
 * @returns {() => Promise<void>} */
function holdNextFlash() {
    const animation = deferred();
    mocks.flashBackground.mockImplementationOnce((_ele, _color, _duration, callback) =>
        animation.promise.then(() => callback?.()));
    return async () => { animation.resolve(); await animation.promise; };
}

/**
 * Build a fake TV MarkerAction.
 * @param {number} markerId
 * @param {{ showId?: number, seasonId?: number, episodeId?: number, sectionId?: number, readded?: boolean }} options */
function tvAction(markerId, { showId=10, seasonId=20, episodeId=30, sectionId=1, readded=false }={}) {
    return {
        marker_id : markerId,
        parent_id : episodeId,
        season_id : seasonId,
        show_id : showId,
        section_id : sectionId,
        marker_type : 'intro',
        start : 0,
        end : 30000,
        modified_at : null,
        created_at : 1700000000,
        final : false,
        user_created : true,
        readded : readded,
        readded_id : readded ? markerId + 1000 : -1,
        episodeData : { seasonIndex : 1, index : 1, title : 'Episode 1', showName : 'Show' },
    };
}

/** Convert a list of TV MarkerActions into the nested allPurges response shape. */
function tvPurgeSection(actions) {
    const section = {};
    for (const action of actions) {
        section[action.show_id] ??= {};
        section[action.show_id][action.season_id] ??= {};
        section[action.show_id][action.season_id][action.parent_id] ??= {};
        section[action.show_id][action.season_id][action.parent_id][action.marker_id] = action;
    }

    return section;
}

/**
 * Build a dummy purged section like the one TVPurgeRow sends to onPurgedMarkerAction after a single marker
 * is restored or ignored.
 * @param {object} action */
async function dummySectionFor(action) {
    const { PurgedEpisode, PurgedSeason, PurgedShow, PurgedTVSection } = await import('../../Client/Script/PurgedMarkerCache.js');
    const library = new PurgedTVSection();
    const show = new PurgedShow(action.show_id, library);
    const season = new PurgedSeason(action.season_id, show);
    const episode = new PurgedEpisode(action.parent_id, season);
    library.addInternal(show.id, show);
    show.addInternal(season.id, season);
    season.addInternal(episode.id, episode);
    episode.addNewMarker(action);
    return library;
}

/** Load the given action into the cache and show the single-episode purge overlay for it. */
async function showSingleEpisodeRow(action) {
    mocks.serverCommands.purgeCheck.mockResolvedValueOnce([action]);
    await PurgedMarkers.getPurgedShowMarkers(action.show_id);
    PurgedMarkers.showSingleEpisode(action.parent_id, null);
    const row = document.getElementById(`purgerow_${action.marker_id}`);
    expect(row).not.toBeNull();
    return row;
}

const $$ = (selector, parent=document) => parent.querySelector(selector);
const isHidden = (ele) => ele.classList.contains('hidden');
const firstArg = ([arg]) => arg;

/** Let already-settled request promises run their continuations. */
const flushPromises = () => new Promise(resolve => { setTimeout(resolve, 0); });

/** Return whether the given promise has already settled. */
const isSettled = promise => Promise.race([promise.then(() => true, () => true), Promise.resolve(false)]);

describe('PurgedMarkerManager', () => {
    beforeEach(async () => {
        mocks.clientState.section = 1;
        mocks.clientState.sectionType = TV;
        for (const fn of Object.values(mocks.serverCommands)) {
            fn.mockReset();
        }

        mocks.overlay.build.mockClear();
        mocks.errorResponseOverlay.mockClear();
        mocks.flashBackground.mockClear();
        mocks.notifyPurgeChange.mockClear();
        await loadManager();
    });

    describe('purge cache', () => {
        it('reports new purges for a show whose previous purges were all resolved', async () => {
            const first = tvAction(100);
            mocks.serverCommands.purgeCheck.mockResolvedValueOnce([first]);
            await PurgedMarkers.getPurgedShowMarkers(10);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(20)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(30)).toBe(1);

            // Resolve (restore/ignore) the only purged marker for the show.
            await PurgedMarkers.onPurgedMarkerAction(await dummySectionFor(first), {}, {}, {});
            expect(PurgedMarkers.getPurgeCount(10)).toBe(0);
            expect(PurgedMarkers.getPurgeCount(20)).toBe(0);
            expect(PurgedMarkers.getPurgeCount(30)).toBe(0);

            // Plex purges another marker in the same episode, and a later purge_check finds it.
            mocks.serverCommands.purgeCheck.mockResolvedValueOnce([tvAction(101)]);
            await PurgedMarkers.getPurgedShowMarkers(10);
            expect(mocks.serverCommands.purgeCheck).toHaveBeenCalledTimes(2);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(20)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(30)).toBe(1);

            PurgedMarkers.showSingleEpisode(30, null);
            expect(mocks.overlay.build).toHaveBeenCalledOnce();
            expect(document.getElementById('purgerow_101')).not.toBeNull();
        });

        it('keeps sibling groups cached when only one episode is resolved', async () => {
            const ep1 = tvAction(100, { episodeId : 30 });
            const ep2 = tvAction(200, { episodeId : 31 });
            mocks.serverCommands.purgeCheck.mockResolvedValueOnce([ep1, ep2]);
            await PurgedMarkers.getPurgedShowMarkers(10);

            await PurgedMarkers.onPurgedMarkerAction(await dummySectionFor(ep1), {}, {}, {});
            expect(PurgedMarkers.getPurgeCount(30)).toBe(0);
            expect(PurgedMarkers.getPurgeCount(31)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(20)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(1);
        });
    });

    describe('findPurgedMarkers', () => {
        it('attributes the response to the section that was queried, not the one active when it returns', async () => {
            const request = deferred();
            mocks.serverCommands.allPurges.mockReturnValueOnce(request.promise);

            const find = PurgedMarkers.findPurgedMarkers();
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledWith(1);

            // The user switches to another TV library before the response comes back.
            mocks.clientState.section = 2;
            request.resolve(tvPurgeSection([tvAction(100, { sectionId : 1 })]));
            await find;

            expect(mocks.errorResponseOverlay).not.toHaveBeenCalled();
            expect(PurgedMarkers.getSectionPurgeCount(1)).toBe(1);

            // The overlay for section 1 shouldn't pop up on top of section 2.
            expect(mocks.overlay.build).not.toHaveBeenCalled();

            // Section 2 was never queried, so it must not be treated as fully cached.
            mocks.serverCommands.allPurges.mockResolvedValueOnce({});
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(2);
            expect(mocks.serverCommands.allPurges).toHaveBeenLastCalledWith(2);

            // But section 1 was, so going back to it shouldn't query again.
            mocks.clientState.section = 1;
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(2);
        });

        it('parses the response using the type of the section that was queried', async () => {
            const request = deferred();
            mocks.serverCommands.allPurges.mockReturnValueOnce(request.promise);

            const find = PurgedMarkers.findPurgedMarkers(true /*dryRun*/);

            // The user switches to a movie library before the response comes back.
            mocks.clientState.section = 2;
            mocks.clientState.sectionType = Movie;
            request.resolve(tvPurgeSection([tvAction(100, { sectionId : 1 })]));
            await find;

            expect(mocks.errorResponseOverlay).not.toHaveBeenCalled();
            expect(PurgedMarkers.getSectionPurgeCount(1)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(1);
        });

        it('still shows the overlay if the section did not change', async () => {
            mocks.serverCommands.allPurges.mockResolvedValueOnce(tvPurgeSection([tvAction(100)]));
            await PurgedMarkers.findPurgedMarkers();
            expect(mocks.overlay.build).toHaveBeenCalledOnce();
            expect(document.getElementById('purgerow_100')).not.toBeNull();
        });

        it('shares a single all_purges request between everything that needs it at the same time', async () => {
            // E.g. loading a library and building its section options row both look for purges.
            const failed = deferred();
            mocks.serverCommands.allPurges.mockReturnValueOnce(failed.promise);
            let requests = [PurgedMarkers.findPurgedMarkers(true /*dryRun*/), PurgedMarkers.findPurgedMarkers(true /*dryRun*/)];
            failed.reject(new Error('failed'));
            await Promise.all(requests);
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(1);

            // A failed request isn't reused.
            const request = deferred();
            mocks.serverCommands.allPurges.mockReturnValueOnce(request.promise);
            requests = [PurgedMarkers.findPurgedMarkers(true /*dryRun*/), PurgedMarkers.findPurgedMarkers(true /*dryRun*/)];
            request.resolve(tvPurgeSection([tvAction(100)]));
            await Promise.all(requests);

            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(2);
            expect(PurgedMarkers.getSectionPurgeCount(1)).toBe(1);
        });

        it('waits for an in-progress request instead of using the purges it already has', async () => {
            mocks.serverCommands.allPurges.mockResolvedValueOnce(tvPurgeSection([tvAction(100)]));
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);

            const request = deferred();
            mocks.serverCommands.allPurges.mockReturnValueOnce(request.promise);
            PurgedMarkers.invalidateSection(1);
            const first = PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            const second = PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            await flushPromises();
            expect(await isSettled(second)).toBe(false);

            request.resolve(tvPurgeSection([tvAction(100), tvAction(101)]));
            await Promise.all([first, second]);
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(2);
            expect(PurgedMarkers.getSectionPurgeCount(1)).toBe(2);
        });

        it('only requests purges again after the section is invalidated, and replaces the old ones', async () => {
            mocks.serverCommands.allPurges.mockResolvedValueOnce(tvPurgeSection([tvAction(100), tvAction(101, { episodeId : 31 })]));
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(1);
            expect(PurgedMarkers.getPurgeCount(31)).toBe(1);

            // E.g. the library was loaded again after Plex deleted another marker, and the purged marker
            // of episode 31 was restored by a different client.
            mocks.serverCommands.allPurges.mockResolvedValueOnce(tvPurgeSection([tvAction(100), tvAction(102)]));
            PurgedMarkers.invalidateSection(1);
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            expect(mocks.serverCommands.allPurges).toHaveBeenCalledTimes(2);
            expect(PurgedMarkers.getSectionPurgeCount(1)).toBe(2);
            expect(PurgedMarkers.getPurgeCount(30)).toBe(2);
            expect(PurgedMarkers.getPurgeCount(31)).toBe(0);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(2);
        });

        it('replaces purges found when opening a show with the ones from all_purges', async () => {
            mocks.serverCommands.purgeCheck.mockResolvedValueOnce([tvAction(100)]);
            await PurgedMarkers.getPurgedShowMarkers(10);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(1);

            // E.g. the marker was restored by a different client, and Plex deleted a different one.
            mocks.serverCommands.allPurges.mockResolvedValueOnce(tvPurgeSection([tvAction(101, { episodeId : 31 })]));
            await PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
            expect(PurgedMarkers.getSectionPurgeCount(1)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(10)).toBe(1);
            expect(PurgedMarkers.getPurgeCount(30)).toBe(0);
            expect(PurgedMarkers.getPurgeCount(31)).toBe(1);

            // The section's purges are complete, so opening the show again doesn't need to ask the server.
            await PurgedMarkers.getPurgedShowMarkers(10);
            expect(mocks.serverCommands.purgeCheck).toHaveBeenCalledTimes(1);
        });
    });

    describe('row actions', () => {
        it('does not let Cancel undo an ignore that is in progress', async () => {
            const row = await showSingleEpisodeRow(tvAction(100));
            const typeCellText = row.children[0].textContent;

            const request = deferred();
            mocks.serverCommands.ignorePurge.mockReturnValueOnce(request.promise);

            $$('.ignoreButton', row).click();
            $$('.ignoreConfirm', row).click();
            expect(mocks.serverCommands.ignorePurge).toHaveBeenCalledOnce();

            // Cancelling while the request is in flight should do nothing.
            $$('.ignoreCancel', row).click();
            expect(isHidden($$('.ignoreCancel', row))).toBe(false);
            expect(isHidden($$('.ignoreConfirm', row))).toBe(false);
            expect(isHidden($$('.restoreButton', row))).toBe(true);
            expect(row.children[0].classList.contains('spanningTableRow')).toBe(true);

            // The request fails, and the row is reset to its original state.
            request.reject(new Error('Failed'));
            await flushPromises();
            expect(isHidden($$('.restoreButton', row))).toBe(false);
            expect(row.children[0].classList.contains('spanningTableRow')).toBe(false);
            expect(row.children[0].textContent).toBe(typeCellText);

            // And the buttons work again.
            $$('.ignoreButton', row).click();
            expect(isHidden($$('.ignoreConfirm', row))).toBe(false);
            $$('.ignoreCancel', row).click();
            expect(isHidden($$('.ignoreConfirm', row))).toBe(true);
            expect(isHidden($$('.restoreButton', row))).toBe(false);
        });

        it('restores the delete icon after a failed re-delete', async () => {
            const row = await showSingleEpisodeRow(tvAction(100, { readded : true }));
            const restoreIcon = () => $$('.restoreButton svg', row).getAttribute('data-icon');
            expect(restoreIcon()).toBe('delete');

            mocks.serverCommands.restorePurge.mockRejectedValueOnce(new Error('Failed'));
            $$('.restoreButton', row).click();
            expect(restoreIcon()).toBe('loading');
            await flushPromises();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();
            expect(restoreIcon()).toBe('delete');
        });

        it('restores the confirm icon after a failed restore', async () => {
            const row = await showSingleEpisodeRow(tvAction(100));
            const restoreIcon = () => $$('.restoreButton svg', row).getAttribute('data-icon');
            expect(restoreIcon()).toBe('confirm');

            mocks.serverCommands.restorePurge.mockRejectedValueOnce(new Error('Failed'));
            $$('.restoreButton', row).click();
            expect(restoreIcon()).toBe('loading');
            await flushPromises();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();
            expect(restoreIcon()).toBe('confirm');
        });
    });

    describe('overlapping actions', () => {
        const restoreResponse = () => ({ newMarkers : {}, deletedMarkers : {}, modifiedMarkers : {}, ignoredMarkers : 0 });
        const restoredIds = (call) => call[0].restoreIds.slice().sort((a, b) => a - b);

        /** Show the section-wide overlay for two shows with two purged markers each. */
        async function showSectionOverlay() {
            mocks.serverCommands.allPurges.mockResolvedValueOnce(tvPurgeSection([
                tvAction(100, { showId : 10, seasonId : 20, episodeId : 30 }),
                tvAction(101, { showId : 10, seasonId : 20, episodeId : 30 }),
                tvAction(200, { showId : 11, seasonId : 21, episodeId : 31 }),
                tvAction(201, { showId : 11, seasonId : 21, episodeId : 31 }),
            ]));
            await PurgedMarkers.findPurgedMarkers();
            expect(mocks.overlay.build).toHaveBeenCalledOnce();
        }

        it('does not send a show\'s markers again while its Restore All is pending', async () => {
            await showSectionOverlay();
            const request = deferred();
            mocks.serverCommands.restorePurge.mockReturnValueOnce(request.promise);

            $$('#purgeshow_bulk_10 .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();
            expect(restoredIds(mocks.serverCommands.restorePurge.mock.calls[0])).toEqual([100, 101]);

            // Restore All Markers while the show's request is in flight.
            $$('#purge_all .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();

            // The show's request succeeds, but the success animation hasn't finished yet.
            const finishFlash = holdNextFlash();
            request.resolve(restoreResponse());
            await flushPromises();
            expect(mocks.flashBackground).toHaveBeenCalledOnce();

            $$('#purge_all .restoreButton').click();
            $$('#purgeshow_bulk_11 .ignoreButton').click();
            $$('#purgeshow_bulk_11 .ignoreConfirm').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();
            expect(mocks.serverCommands.ignorePurge).not.toHaveBeenCalled();

            await finishFlash();
            await flushPromises();
            expect(mocks.notifyPurgeChange).toHaveBeenCalledOnce();

            // Now that the first show is handled, Restore All Markers only applies to the second.
            $$('#purge_all .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledTimes(2);
            expect(restoredIds(mocks.serverCommands.restorePurge.mock.calls[1])).toEqual([200, 201]);
        });

        it('does not let a table action include a row whose restore is pending', async () => {
            mocks.serverCommands.purgeCheck.mockResolvedValueOnce([tvAction(100), tvAction(101)]);
            await PurgedMarkers.getPurgedShowMarkers(10);
            PurgedMarkers.showSingleShow(10, null);

            const request = deferred();
            mocks.serverCommands.restorePurge.mockReturnValueOnce(request.promise);
            $$('#purgerow_100 .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();
            expect(restoredIds(mocks.serverCommands.restorePurge.mock.calls[0])).toEqual([100]);

            $$('#purgeshow_bulk_10 .restoreButton').click();
            $$('#purgerow_101 .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();

            request.resolve(restoreResponse());
            await flushPromises();
            expect(mocks.notifyPurgeChange).toHaveBeenCalledOnce();

            $$('#purgeshow_bulk_10 .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledTimes(2);
            expect(restoredIds(mocks.serverCommands.restorePurge.mock.calls[1])).toEqual([101]);
        });

        it('lets other actions through after a failed request', async () => {
            await showSectionOverlay();
            mocks.serverCommands.ignorePurge.mockRejectedValueOnce(new Error('Failed'));
            $$('#purgeshow_bulk_10 .ignoreButton').click();
            $$('#purgeshow_bulk_10 .ignoreConfirm').click();
            expect(mocks.serverCommands.ignorePurge).toHaveBeenCalledOnce();
            await flushPromises();

            mocks.serverCommands.restorePurge.mockResolvedValueOnce(restoreResponse());
            $$('#purge_all .restoreButton').click();
            expect(mocks.serverCommands.restorePurge).toHaveBeenCalledOnce();
            expect(restoredIds(mocks.serverCommands.restorePurge.mock.calls[0])).toEqual([100, 101, 200, 201]);
        });
    });

    describe('detached warning', () => {
        it('puts the warning tooltip on a wrapper instead of the SVG icon, which may be a placeholder', async () => {
            const action = tvAction(100);
            action.incompleteDetached = true;
            await showSingleEpisodeRow(action);

            const icon = $$('svg[data-icon="warn"]');
            expect(icon).not.toBeNull();

            // getSvgIcon may return a placeholder that's later replaced, dropping any listeners attached to it.
            const setTooltip = (await import('../../Client/Script/Tooltip.js')).default.setTooltip;
            const targets = setTooltip.mock.calls.map(firstArg);
            expect(targets).not.toContain(icon);
            expect(targets).toContain(icon.parentElement);
            expect(icon.parentElement.tagName).toBe('SPAN');
        });
    });
});
