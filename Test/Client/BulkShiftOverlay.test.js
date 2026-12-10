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
import Overlay from '../../Client/Script/Overlay.js';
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

describe('BulkShiftOverlay repeated apply', () => {
    const buttonIds = ['shiftApply', 'shiftForceApplyMain', 'shiftForceApplySub'];
    const buttonPairs = buttonIds.flatMap(first => buttonIds.map(second => [first, second]));
    const success = { applied : true, conflict : false, overflow : false, allMarkers : [] };
    const conflict = { applied : false, conflict : true, overflow : false, allMarkers : [], episodeData : {} };
    const overflow = { applied : false, conflict : false, overflow : true, allMarkers : [], episodeData : {} };

    const click = id => document.getElementById(id).click();

    /** Let all pending promise callbacks run. Requests and animations are mocked, so nothing else needs to be waited on. */
    const flush = () => new Promise(r => { setTimeout(r); });

    /** Make an attempt that fails due to overflow, which adds the secondary force apply button. */
    const addSecondaryButton = async () => {
        ServerCommands.shift.mockClear();
        ServerCommands.shift.mockResolvedValueOnce(overflow);
        click('shiftApply');
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
        expect(document.querySelectorAll('.shiftForceApply').length).toBe(2);
        ServerCommands.shift.mockClear();
        flashBackground.mockClear();
    };

    /** Show a new overlay with a valid shift and all three apply buttons available. */
    const showOverlay = async () => {
        new BulkShiftOverlay({ metadataId : 1, title : 'Show' }).show(document.body);
        enterTime('shiftStartTime', '1000');
        await addSecondaryButton();
    };

    /** Keep the next shift request pending until it's explicitly completed. */
    const deferShift = () => {
        const deferred = Promise.withResolvers();
        ServerCommands.shift.mockReturnValueOnce(deferred.promise);
        return deferred;
    };

    beforeEach(() => {
        Overlay.dismiss.mockClear();
        flashBackground.mockReset();
        flashBackground.mockResolvedValue();
        ServerCommands.shift.mockReset();
        ServerCommands.shift.mockResolvedValue(success);
    });

    it.each(buttonPairs)('ignores %s -> %s while a request is in flight', async (first, second) => {
        await showOverlay();
        const request = deferShift();
        click(first);
        click(second);
        await flush();
        click(second);
        expect(ServerCommands.shift).toHaveBeenCalledOnce();

        request.resolve(success);
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
        expect(Overlay.dismiss).toHaveBeenCalled();
    });

    it.each(buttonIds)('ignores the keyboard while a %s request is in flight', async first => {
        await showOverlay();
        deferShift();
        for (const id of [first, ...buttonIds]) {
            document.getElementById(id).dispatchEvent(new KeyboardEvent('keydown', { key : 'Enter', bubbles : true }));
            await flush();
        }

        expect(ServerCommands.shift).toHaveBeenCalledOnce();
    });

    it.each(buttonPairs)('ignores %s -> %s after the shift was applied', async (first, second) => {
        await showOverlay();
        const flash = Promise.withResolvers();
        flashBackground.mockReturnValue(flash.promise);
        click(first);
        await flush();

        // The success animation is in progress.
        expect(flashBackground).toHaveBeenCalled();
        expect(Overlay.dismiss).not.toHaveBeenCalled();
        click(second);
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();

        // The buttons are still available while the dismissed overlay fades out.
        flash.resolve();
        await flush();
        expect(Overlay.dismiss).toHaveBeenCalled();
        click(second);
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
    });

    const failures = {
        conflict : request => request.resolve(conflict),
        overflow : request => request.resolve(overflow),
        error : request => request.reject(new Error('Request failed')),
    };

    // Conflicts aren't possible when forcing the shift.
    const failurePairs = Object.keys(failures).flatMap(failure => buttonPairs.map(pair => [...pair, failure]))
        .filter(([first, , failure]) => failure !== 'conflict' || first === 'shiftApply');

    it.each(failurePairs)('allows %s -> %s after a failed request (%s)', async (first, second, failure) => {
        await showOverlay();
        const request = deferShift();
        click(first);
        failures[failure](request);
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
        expect(Overlay.dismiss).not.toHaveBeenCalled();

        // Some messages replace the secondary button.
        if (!document.getElementById(second)) {
            await addSecondaryButton();
        }

        ServerCommands.shift.mockClear();
        click(second);
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
        expect(Overlay.dismiss).toHaveBeenCalled();
    });

    it.each(buttonPairs)('allows %s -> %s after an invalid shift', async (first, second) => {
        await showOverlay();
        enterTime('shiftStartTime', 'abc');
        click(first);
        await flush();
        expect(ServerCommands.shift).not.toHaveBeenCalled();

        enterTime('shiftStartTime', '1000');
        if (!document.getElementById(second)) {
            await addSecondaryButton();
        }

        click(second);
        await flush();
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
        expect(Overlay.dismiss).toHaveBeenCalled();
    });

    it('flashes the apply button if the request fails', async () => {
        await showOverlay();
        deferShift().reject(new Error('Request failed'));
        click('shiftApply');
        await flush();
        expect(flashBackground).toHaveBeenCalledOnce();
        expect(flashBackground.mock.calls[0][0]).toBe('shiftApply');
    });

    it.each(buttonIds)('does not affect %s in a new overlay', async id => {
        await showOverlay();
        const oldRequest = deferShift();
        click('shiftApply');
        document.body.innerHTML = '';

        await showOverlay();
        deferShift();
        click(id);
        expect(ServerCommands.shift).toHaveBeenCalledOnce();

        // The old request failing doesn't allow for duplicate requests in the new overlay.
        oldRequest.reject(new Error('Request failed'));
        await flush();
        click(id);
        expect(ServerCommands.shift).toHaveBeenCalledOnce();
    });
});
