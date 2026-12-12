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
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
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
});
