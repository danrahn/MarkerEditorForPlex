import { beforeEach, describe, expect, it, vi } from 'vitest';

let CopyMarkerOverlay;
let Overlay;
let getAllEpisodes;

async function loadCopyMarkerOverlayModule() {
    vi.resetModules();
    getAllEpisodes = vi.fn();
    vi.doMock('../../Client/Script/AnimationHelpers.js', () => ({
        animateOpacity : (_element, _start, _end, _duration, callback) => {
            callback?.();
            return Promise.resolve();
        },
        flashBackground : vi.fn(() => Promise.resolve()),
    }));
    vi.doMock('../../Client/Script/SVGHelper.js', () => ({
        getSvgIcon : () => document.createElement('span'),
    }));
    vi.doMock('../../Client/Script/Tooltip.js', () => ({
        default : {
            clearStaleTooltips : vi.fn(),
            dismiss : vi.fn(),
            onScroll : vi.fn(),
            removeTooltip : vi.fn(),
            setTooltip : vi.fn(),
        },
        TooltipTextSize : { Smaller : 0, Regular : 1, Larger : 2 },
    }));
    vi.doMock('../../Client/Script/Commands.js', () => ({
        ServerCommands : {
            getAllEpisodes,
        },
    }));

    ({ CopyMarkerOverlay } = await import('../../Client/Script/MarkerTable/CopyMarkerOverlay.js'));
    ({ default : Overlay } = await import('../../Client/Script/Overlay.js'));
}

function marker(id, start, end) {
    return { id : id, start : start, end : end, markerType : 'credits' };
}

/**
 * Create a stand-in for the episode whose markers are being copied. */
function sourceEpisode(markers) {
    return {
        metadataId : 1,
        seasonIndex : 1,
        index : 1,
        markerTable : () => ({ markers : () => markers }),
    };
}

function targetEpisode(metadataId, seasonIndex, index, duration, markers=[]) {
    return {
        metadataId : metadataId,
        seasonIndex : seasonIndex,
        index : index,
        title : `Episode ${index}`,
        duration : duration,
        markers : markers,
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function statusFor(sourceMarker, existingMarker) {
    getAllEpisodes.mockResolvedValue([
        targetEpisode(1, 1, 1, 1_500_000),
        targetEpisode(2, 1, 2, 1_500_000, [existingMarker]),
    ]);

    return new CopyMarkerOverlay(sourceEpisode([sourceMarker]), null).show().then(() => targetRows()[0].cells[3].textContent);
}

function $$checkbox(selector) {
    return document.querySelector(`${selector} input[type=checkbox]`);
}

function targetRows() {
    return [...document.querySelectorAll('#episodeSelectionTable tbody tr')];
}

describe('CopyMarkerOverlay', () => {
    beforeEach(async () => {
        document.body.innerHTML = '';
        await loadCopyMarkerOverlayModule();
    });

    it('sorts target episodes by episode number within a season', async () => {
        getAllEpisodes.mockResolvedValue([
            targetEpisode(1, 1, 1, 1_500_000),
            targetEpisode(7, 1, 7, 1_500_000),
            targetEpisode(3, 1, 3, 1_500_000),
            targetEpisode(5, 1, 5, 1_500_000),
            targetEpisode(2, 1, 2, 1_500_000),
        ]);

        await new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();

        expect(targetRows().map(row => row.cells[1].textContent)).toEqual(['S01E02', 'S01E03', 'S01E05', 'S01E07']);
    });

    it('warns when a copied marker runs past the end of a shorter episode', async () => {
        // [20:00-25:00] copied to a 22 minute episode with no other markers.
        getAllEpisodes.mockResolvedValue([
            targetEpisode(1, 1, 1, 1_500_000),
            targetEpisode(2, 1, 2, 1_320_000),
        ]);

        await new CopyMarkerOverlay(sourceEpisode([marker(10, 1_200_000, 1_500_000)]), null).show();

        const rows = targetRows();
        expect(rows).toHaveLength(1);
        expect(rows[0].cells[3].textContent).toBe('Too long');
    });

    it('does not replace a different overlay if the original was dismissed before data arrived', async () => {
        const request = deferred();
        getAllEpisodes.mockReturnValue(request.promise);

        const showPromise = new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();
        await Promise.resolve();
        expect(Overlay.showing()).toBe(true);

        // The user dismisses the loading overlay and opens something else.
        Overlay.dismiss();
        const other = document.createElement('div');
        other.id = 'otherOverlay';
        other.appendChild(document.createElement('button'));
        await Overlay.build({ dismissible : true }, other);
        const addDismissEvent = vi.spyOn(Overlay, 'addDismissEvent');

        request.resolve([targetEpisode(2, 1, 2, 1_500_000)]);
        await showPromise;

        expect(other.isConnected).toBe(true);
        expect(document.querySelector('#markerCopyOverlay')).toBeNull();
        expect(addDismissEvent).not.toHaveBeenCalled();
    });

    it('shows an error instead of staying on the loading screen if the episode request fails', async () => {
        const request = deferred();
        getAllEpisodes.mockReturnValue(request.promise);

        const showPromise = new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();
        await vi.waitFor(() => expect(Overlay.showing()).toBe(true));

        request.reject(new Error('Server unavailable'));
        await expect(showPromise).resolves.toBeUndefined();

        await vi.waitFor(() => expect(document.querySelector('#overlayMessage')?.textContent).toContain('Server unavailable'));
        expect(document.querySelector('#markerCopyOverlay')).toBeNull();
    });

    it('does not replace a different overlay if the episode request fails after the original was dismissed', async () => {
        const request = deferred();
        getAllEpisodes.mockReturnValue(request.promise);

        const showPromise = new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();
        await vi.waitFor(() => expect(Overlay.showing()).toBe(true));

        Overlay.dismiss();
        const other = document.createElement('div');
        other.id = 'otherOverlay';
        other.appendChild(document.createElement('button'));
        await Overlay.build({ dismissible : true }, other);

        request.reject(new Error('Server unavailable'));
        await expect(showPromise).resolves.toBeUndefined();
        await new Promise(r => { setTimeout(r, 0); });

        expect(other.isConnected).toBe(true);
        expect(document.querySelector('#overlayMessage')).toBeNull();
    });

    it('sorts the season filter numerically', async () => {
        getAllEpisodes.mockResolvedValue([
            targetEpisode(1, 1, 1, 1_500_000),
            targetEpisode(20, 10, 1, 1_500_000),
            targetEpisode(30, 2, 1, 1_500_000),
            targetEpisode(40, 11, 1, 1_500_000),
        ]);

        await new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();

        const options = [...document.querySelectorAll('#markerCopySeasonSelect option')].map(o => o.textContent);
        expect(options).toEqual(['All Seasons', 'Season 1', 'Season 2', 'Season 10', 'Season 11']);
    });

    it('inserts episode titles as text, not HTML', async () => {
        const episode = targetEpisode(2, 1, 2, 1_500_000);
        episode.title = 'A <b>bold</b> & <img src=x> title';
        getAllEpisodes.mockResolvedValue([targetEpisode(1, 1, 1, 1_500_000), episode]);

        await new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();

        const titleCell = targetRows()[0].cells[2];
        expect(titleCell.textContent).toBe(episode.title);
        expect(titleCell.querySelector('b, img')).toBeNull();
    });

    it('does not reuse checkbox ids between source markers and target episodes with the same id', async () => {
        getAllEpisodes.mockResolvedValue([
            targetEpisode(1, 1, 1, 1_500_000),
            targetEpisode(10, 1, 2, 1_500_000),
        ]);

        await new CopyMarkerOverlay(sourceEpisode([marker(10, 0, 30_000)]), null).show();

        const ids = [...document.querySelectorAll('#markerCopyOverlay input[type=checkbox]')].map(c => c.id).filter(id => id);
        expect(new Set(ids).size).toBe(ids.length);

        // Clicking the target episode's checkbox toggles that episode, not the source marker.
        const episodeCheckbox = $$checkbox('#episodeSelectionTable tbody');
        const markerCheckbox = $$checkbox('#markerSelectionTable tbody');
        document.querySelector(`label[for="${episodeCheckbox.id}"]`).click();
        expect(episodeCheckbox.checked).toBe(false);
        expect(markerCheckbox.checked).toBe(true);
    });

    it('treats a copied marker that ends where an existing marker starts as overlapping', async () => {
        expect(await statusFor(marker(10, 30_000, 60_000), marker(20, 60_000, 90_000))).toBe('Overlap');
    });

    it('treats a copied marker that starts where an existing marker ends as overlapping', async () => {
        expect(await statusFor(marker(10, 90_000, 120_000), marker(20, 60_000, 90_000))).toBe('Overlap');
    });

    it('does not flag markers that are separated from existing markers', async () => {
        expect(await statusFor(marker(10, 90_001, 120_000), marker(20, 60_000, 90_000))).toBe('No issues');
    });
});
