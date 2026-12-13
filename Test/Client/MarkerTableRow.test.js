import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animateOpacity : vi.fn(() => Promise.resolve()),
    flashBackground : vi.fn(() => Promise.resolve()),
    slideDown : vi.fn(() => Promise.resolve()),
    slideUp : vi.fn(() => Promise.resolve()),
}));

vi.mock('../../Client/Script/ClientSettings.js', () => ({
    ClientSettings : {
        useThumbnails : () => false,
        collapseThumbnails : () => false,
        autoLoadThumbnails : () => false,
    },
}));

vi.mock('../../Client/Script/Commands.js', () => ({
    ServerCommands : { delete : vi.fn() },
}));

vi.mock('../../Client/Script/ErrorHandling.js', async importOriginal => ({
    ...await importOriginal(),
    errorToast : vi.fn(),
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

vi.mock('../../Client/Script/Tooltip.js', () => ({
    default : {
        dismiss : vi.fn(),
        removeTooltip : vi.fn(),
        setText : vi.fn(),
        setTooltip : vi.fn(),
    },
    TooltipTextSize : {},
}));

import { Attributes } from '../../Client/Script/DataAttributes.js';
import { errorToast } from '../../Client/Script/ErrorHandling.js';
import { ExistingMarkerRow } from '../../Client/Script/MarkerTable/MarkerTableRow.js';
import FetchError from '../../Client/Script/FetchError.js';
import { MarkerType } from '../../Shared/MarkerType.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

// Note: click handlers are async, so exceptions thrown in them surface as unhandled rejections, which fail the run.
describe('ExistingMarkerRow inline delete', () => {
    const markerId = 100;

    /** @type {ExistingMarkerRow} */
    let row;
    let deleteMarker;

    const navTarget = name => row.row().querySelector(`[${Attributes.TableNav}="${name}"]`);
    const confirmText = () => row.row().querySelector('.inlineMarkerDeleteConfirm');

    /** Let all pending promise callbacks run. Requests and animations are mocked, so nothing else needs to be waited on. */
    const flush = () => new Promise(r => { setTimeout(r); });

    const startDelete = async () => {
        navTarget('delete').click();
        await flush();
        expect(confirmText()).not.toBeNull();
    };

    beforeEach(() => {
        vi.clearAllMocks();
        deleteMarker = vi.fn();
        const mediaItem = { duration : 600000, metadataId : 1, hasThumbnails : false, markerTable : () => ({ deleteMarker }) };
        const parentRow = { baseItem : () => mediaItem, mediaItem : () => mediaItem };
        const marker = { id : markerId, start : 60000, end : 120000, markerType : MarkerType.Intro, createDate : 0, modifiedDate : null };
        row = new ExistingMarkerRow(marker, parentRow, []);
        const table = document.createElement('table');
        table.appendChild(row.row());
        document.body.appendChild(table);
    });

    it('shows the error message when the delete fails', async () => {
        ServerCommands.delete.mockRejectedValueOnce(new FetchError('Marker does not exist'));
        await startDelete();
        navTarget('confirm-del').click();
        await flush();

        expect(errorToast).toHaveBeenCalledOnce();
        const message = errorToast.mock.calls[0][0];
        expect(message.textContent).toContain('Failed to delete marker.');
        expect(message.textContent).toContain('Marker does not exist');

        // The confirmation UI is removed after the failure.
        expect(confirmText()).toBeNull();
        expect(navTarget('confirm-del')).toBeNull();
        expect(navTarget('delete')).not.toBeNull();
    });

    it('only sends one delete request when confirming twice', async () => {
        const deferred = Promise.withResolvers();
        ServerCommands.delete.mockReturnValueOnce(deferred.promise);
        await startDelete();
        navTarget('confirm-del').click();
        navTarget('confirm-del').click();
        await flush();

        expect(ServerCommands.delete).toHaveBeenCalledOnce();
        deferred.resolve({ id : markerId, start : 60000, end : 120000, markerType : MarkerType.Intro, parentId : 1 });
        await flush();

        expect(deleteMarker).toHaveBeenCalledOnce();
    });

    it('can cancel the delete twice', async () => {
        await startDelete();
        navTarget('cancel-del').click();
        navTarget('cancel-del').click();
        await flush();

        expect(confirmText()).toBeNull();
        expect(navTarget('cancel-del')).toBeNull();
        expect(navTarget('delete')).not.toBeNull();
        expect(navTarget('delete').closest('.hidden')).toBeNull();
    });

    it('can cancel the delete while a failed delete is cleaning up', async () => {
        ServerCommands.delete.mockRejectedValueOnce(new FetchError('Marker does not exist'));
        await startDelete();
        navTarget('confirm-del').click();
        navTarget('cancel-del').click();
        await flush();

        expect(confirmText()).toBeNull();
        expect(navTarget('delete')).not.toBeNull();
    });
});
