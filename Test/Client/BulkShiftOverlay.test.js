import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        addDismissEvent : vi.fn(),
        build : (_options, container) => document.body.appendChild(container),
        dismiss : vi.fn(),
        get : () => null,
        showing : () => true,
    },
}));

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    flashBackground : vi.fn(() => Promise.resolve()),
}));

vi.mock('../../Client/Script/Commands.js', () => ({
    ServerCommands : { shift : vi.fn() },
}));

vi.mock('../../Client/Script/PlexClientState.js', () => ({
    PlexClientState : { notifyBulkActionChange : vi.fn() },
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

import BulkShiftOverlay from '../../Client/Script/BulkShiftOverlay.js';
import { flashBackground } from '../../Client/Script/AnimationHelpers.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

/**
 * Set the value of the given time input, as if it was typed by the user.
 * @param {string} id
 * @param {string} value */
function enterTime(id, value) {
    const input = document.getElementById(id);
    input.value = value;
    input.dispatchEvent(new KeyboardEvent('keyup', { key : value.at(-1), bubbles : true }));
}

describe('BulkShiftOverlay force apply', () => {
    const showOverlay = () => new BulkShiftOverlay({ metadataId : 1, title : 'Show' }).show(document.body);
    const forceApply = () => document.getElementById('shiftForceApplyMain').click();

    /** Verify that the force apply button was flashed, and no request was made. */
    const expectRejected = () => {
        expect(flashBackground).toHaveBeenCalledOnce();
        expect(flashBackground.mock.calls[0][0].id).toBe('shiftForceApplyMain');
        expect(ServerCommands.shift).not.toHaveBeenCalled();
    };

    beforeEach(() => {
        flashBackground.mockClear();
        ServerCommands.shift.mockReset();
        ServerCommands.shift.mockResolvedValue({ applied : true, allMarkers : [] });
    });

    it('does not send a request if no shift was entered', () => {
        showOverlay();
        forceApply();
        expectRejected();
    });

    it.each(['abc', '0'])('does not send a request if the shift is "%s"', value => {
        showOverlay();
        enterTime('shiftStartTime', value);
        forceApply();
        expectRejected();
    });

    it('does not send a request if only one of the separate shifts is valid', () => {
        showOverlay();
        document.getElementById('separateShiftCheck').click();
        enterTime('shiftStartTime', '1000');
        enterTime('shiftEndTime', 'abc');
        forceApply();
        expectRejected();
    });

    it('sends a forced request if the shift is valid', () => {
        showOverlay();
        enterTime('shiftStartTime', '1000');
        forceApply();
        expect(ServerCommands.shift).toHaveBeenCalledExactlyOnceWith(1, 1000, 1000, expect.any(Number), true /*force*/, []);
    });
});
