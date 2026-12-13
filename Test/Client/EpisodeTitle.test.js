import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tests that episodes without a title in Plex are displayed as "Episode N" (matching the
 * main episode list) instead of a blank name.
 */

const checkBulkDelete = vi.fn();

/**
 * Load the BulkDeleteOverlay with mocked server commands and overlay. */
async function loadBulkDeleteOverlay() {
    vi.resetModules();
    checkBulkDelete.mockReset();

    vi.doMock('../../Client/Script/Commands.js', () => ({
        ServerCommands : {
            checkBulkDelete,
        },
    }));

    vi.doMock('../../Client/Script/Overlay.js', () => ({
        default : {
            build : (_options, container) => { document.body.appendChild(container); },
            dismiss : vi.fn(),
            showing : () => true,
            addDismissEvent : vi.fn(),
        },
    }));

    vi.doMock('../../Client/Script/SVGHelper.js', () => ({
        getSvgIcon : () => document.createElement('span'),
    }));

    return (await import('../../Client/Script/BulkDeleteOverlay.js')).default;
}

describe('episodeDisplayTitle', () => {
    it('returns the title when present', async () => {
        const { episodeDisplayTitle } = await import('../../Client/Script/Common.js');
        expect(episodeDisplayTitle({ title : 'Pilot', index : 1 })).toBe('Pilot');
    });

    it('falls back to "Episode N" when the title is empty', async () => {
        const { episodeDisplayTitle } = await import('../../Client/Script/Common.js');
        expect(episodeDisplayTitle({ title : '', index : 4 })).toBe('Episode 4');
    });
});

describe('BulkDeleteOverlay customization table', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    it('shows "Episode N" for episodes without a title', async () => {
        const BulkDeleteOverlay = await loadBulkDeleteOverlay();
        checkBulkDelete.mockResolvedValue({
            markers : [
                { id : 1, parentId : 10, start : 0, end : 1000, markerType : 'intro' },
                { id : 2, parentId : 11, start : 0, end : 1000, markerType : 'intro' },
            ],
            episodeData : {
                10 : { metadataId : 10, seasonIndex : 1, index : 1, title : 'Pilot' },
                11 : { metadataId : 11, seasonIndex : 1, index : 2, title : '' },
            },
        });

        new BulkDeleteOverlay({ title : 'Show', metadataId : 5 }).show(null);
        document.getElementById('deleteCustomize').click();
        await vi.waitFor(() => expect(document.querySelectorAll('#bulkDeleteContainer tbody tr').length).toBe(2));

        const names = [...document.querySelectorAll('#bulkDeleteContainer tbody tr')].map(row => row.children[3].textContent);
        expect(names).toEqual(['Pilot', 'Episode 2']);
    });
});
