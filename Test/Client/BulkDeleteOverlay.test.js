import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        addDismissEvent : vi.fn(),
        build : vi.fn((_options, container) => document.body.appendChild(container)),
        dismiss : vi.fn(),
        get : () => null,
        show : vi.fn(),
        showing : () => true,
    },
}));

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    flashBackground : vi.fn(() => Promise.resolve()),
}));

vi.mock('../../Client/Script/Commands.js', () => ({
    ServerCommands : { bulkDelete : vi.fn(), checkBulkDelete : vi.fn() },
}));

vi.mock('../../Client/Script/PlexClientState.js', () => ({
    PlexClientState : { notifyBulkActionChange : vi.fn() },
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

import BulkDeleteOverlay from '../../Client/Script/BulkDeleteOverlay.js';
import Overlay from '../../Client/Script/Overlay.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

describe('BulkDeleteOverlay', () => {
    beforeEach(() => {
        Overlay.build.mockClear();
        Overlay.dismiss.mockClear();
        Overlay.show.mockClear();
        ServerCommands.bulkDelete.mockReset();
        ServerCommands.checkBulkDelete.mockReset();
    });

    it('only styles the start and end time columns of customization rows', async () => {
        ServerCommands.checkBulkDelete.mockResolvedValue({
            markers : [{ id : 1, parentId : 10, markerType : 'intro', start : 0, end : 10000 }],
            episodeData : { 10 : { seasonIndex : 1, index : 1, title : 'Episode' } },
        });

        new BulkDeleteOverlay({ metadataId : 1, title : 'Show' }).show(document.body);
        document.getElementById('deleteCustomize').click();

        // Columns: checkbox, SxxExx, Type, Name, Start, End
        const row = await vi.waitFor(() => {
            const r = document.querySelector('#bulkDeleteContainer tbody tr');
            expect(r).toBeTruthy();
            return r;
        });

        const cells = [...row.children];
        expect(cells.length).toBe(6);
        const hasClass = (className) => cells.map(c => c.classList.contains(className));
        expect(hasClass('bulkActionOff')).toEqual([false, false, false, false, true, true]);

        // Unchecking the row should gray out the times, not the name.
        const checkbox = row.querySelector('input[type=checkbox]');
        checkbox.click();
        expect(hasClass('bulkActionOff')).toEqual([false, false, false, false, false, false]);
        expect(hasClass('bulkActionInactive')).toEqual([false, false, false, false, true, true]);
    });

    it('restores the original focusBack element after dismissing an error', async () => {
        ServerCommands.bulkDelete.mockRejectedValue(new Error('Failed'));

        const focusBack = document.createElement('button');
        new BulkDeleteOverlay({ metadataId : 1, title : 'Show' }).show(focusBack);
        expect(Overlay.build).toHaveBeenCalledOnce();
        document.getElementById('deleteApply').click();

        await vi.waitFor(() => expect(Overlay.show).toHaveBeenCalledOnce());

        // The error overlay's OK button is invoked like any other button, with the click event and the button.
        const okCallback = Overlay.show.mock.calls[0][2];
        okCallback(new MouseEvent('click'), document.createElement('div'));

        expect(Overlay.build).toHaveBeenCalledTimes(2);
        expect(Overlay.build.mock.calls[1][0].focusBack).toBe(focusBack);
    });

    it('only dismisses after deleting if no markers of the deleted type remain', async () => {
        const marker = (id, markerType) => ({ id : id, parentId : 10, markerType : markerType, start : 0, end : 10000 });
        ServerCommands.checkBulkDelete.mockResolvedValue({ markers : [], episodeData : {} });
        ServerCommands.bulkDelete.mockResolvedValue({ markers : [marker(1, 'intro'), marker(2, 'credits')], deletedMarkers : [] });

        new BulkDeleteOverlay({ metadataId : 1, title : 'Show' }).show(document.body);
        document.getElementById('deleteApply').click();
        await vi.waitFor(() => expect(ServerCommands.checkBulkDelete).toHaveBeenCalledOnce());
        expect(Overlay.dismiss).not.toHaveBeenCalled();

        ServerCommands.bulkDelete.mockResolvedValue({ markers : [], deletedMarkers : [] });
        document.getElementById('deleteApply').click();
        await vi.waitFor(() => expect(Overlay.dismiss).toHaveBeenCalledOnce());
    });
});
