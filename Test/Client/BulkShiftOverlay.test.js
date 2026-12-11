import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        addDismissEvent : vi.fn(),
        build : (_options, container) => document.body.appendChild(container),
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
    ServerCommands : { shift : vi.fn(), checkShift : vi.fn() },
}));

vi.mock('../../Client/Script/PlexClientState.js', () => ({
    PlexClientState : { notifyBulkActionChange : vi.fn() },
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

import { StickySettingsBase, StickySettingsType } from '../../Client/Script/StickySettings/index.js';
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

/**
 * Set the value of the given time input without using the keyboard (e.g. pasting from the context menu).
 * @param {string} id
 * @param {string} value */
function pasteTime(id, value) {
    const input = document.getElementById(id);
    input.value = value;
    input.dispatchEvent(new InputEvent('input', { inputType : 'insertFromPaste', bubbles : true }));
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

    it.each(['abc', '0', '-0', '-0:00'])('does not send a request if the shift is "%s"', value => {
        showOverlay();
        enterTime('shiftStartTime', value);
        forceApply();
        expectRejected();
    });

    it('does not send a request if the shift is adjusted from 0 to -0', () => {
        showOverlay();
        enterTime('shiftStartTime', '0');
        const input = document.getElementById('shiftStartTime');
        for (const type of ['keydown', 'keyup']) {
            input.dispatchEvent(new KeyboardEvent(type, { key : '-', bubbles : true, cancelable : true }));
        }

        expect(input.value).toBe('-0');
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

describe('BulkShiftOverlay input changes', () => {
    const applyIds = ['shiftApply', 'shiftForceApplyMain'];
    const separateInputs = ['shiftStartTime', 'shiftEndTime'];
    const marker = { id : 5, parentId : 10, seasonId : 2, showId : 1, start : 10_000, end : 20_000, markerType : 'intro' };
    const conflict = {
        applied : false,
        conflict : true,
        overflow : false,
        allMarkers : [marker],
        episodeData : { [marker.parentId] : { metadataId : marker.parentId, seasonIndex : 1, index : 1, duration : 100_000 } },
    };

    // Shifts that push part or all of the marker past the end of the episode.
    const cutoffShift = '85000';
    const errorShift = '95000';

    const click = id => document.getElementById(id).click();
    const showOverlay = () => new BulkShiftOverlay({ metadataId : 1, title : 'Show' }).show(document.body);
    const badInput = id => document.getElementById(id).classList.contains('badInput');
    const message = () => document.getElementById('resolveShiftMessage').getAttribute('data-shift-resolve-message');

    /** Show a new overlay with a customization table, after a conflict when attempting to shift markers by 1 second. */
    const showTable = async () => {
        showOverlay();
        enterTime('shiftStartTime', '1000');
        ServerCommands.shift.mockResolvedValueOnce(conflict);
        click('shiftApply');
        await vi.advanceTimersByTimeAsync(250);
        ServerCommands.shift.mockClear();
        expect(newTimes()).toEqual(['00:11.000', '00:21.000']);
    };

    /** Retrieve the new start and end times displayed in the customization table. */
    const newTimes = () => {
        const cells = document.getElementById(`mid_check_${marker.id}`).closest('tr').children;
        return [cells[4].innerText, cells[5].innerText];
    };

    /** Verify that a single shift request was made with the given values. */
    const expectShift = (id, start, end, ignored=[]) => {
        expect(ServerCommands.shift).toHaveBeenCalledExactlyOnceWith(
            1, start, end, expect.any(Number), id !== 'shiftApply' /*force*/, ignored);
    };

    beforeEach(() => {
        vi.useFakeTimers();
        ServerCommands.shift.mockReset();
        ServerCommands.shift.mockResolvedValue({ applied : true, conflict : false, overflow : false, allMarkers : [] });
    });

    afterEach(() => {
        vi.useRealTimers();
        StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.None });
    });

    it.each(applyIds)('%s uses the pasted value', id => {
        showOverlay();
        pasteTime('shiftStartTime', '2000');
        click(id);
        expectShift(id, 2000, 2000);
    });

    it.each(applyIds)('%s uses the pasted value over a previously typed one', id => {
        showOverlay();
        enterTime('shiftStartTime', '5000');
        pasteTime('shiftStartTime', '2000');
        click(id);
        expectShift(id, 2000, 2000);
    });

    it.each(applyIds)('%s uses the input if its value was set without an event', id => {
        showOverlay();
        enterTime('shiftStartTime', '5000');

        // TimeInput strips invalid characters from pasted text. jsdom doesn't support
        // execCommand, so this uses the fallback that sets the value directly.
        const input = document.getElementById('shiftStartTime');
        input.select();
        const paste = new Event('paste', { bubbles : true, cancelable : true });
        paste.clipboardData = { getData : () => '2000ms' };
        input.dispatchEvent(paste);
        expect(input.value).toBe('2000');

        click(id);
        expectShift(id, 2000, 2000);
    });

    const rejectedPairs = applyIds.flatMap(id => ['', '0', 'abc'].map(value => [id, value]));
    it.each(rejectedPairs)('%s rejects a typed value replaced with "%s"', (id, value) => {
        showOverlay();
        enterTime('shiftStartTime', '5000');
        pasteTime('shiftStartTime', value);
        click(id);
        expect(ServerCommands.shift).not.toHaveBeenCalled();
    });

    const separatePairs = applyIds.flatMap(id => separateInputs.map(input => [id, input]));
    it.each(separatePairs)('%s uses a value pasted into %s', (id, inputId) => {
        showOverlay();
        click('separateShiftCheck');
        separateInputs.forEach(input => enterTime(input, '5000'));
        pasteTime(inputId, '2000');
        click(id);
        expectShift(id, ...separateInputs.map(input => input === inputId ? 2000 : 5000));
    });

    it.each(applyIds)('%s ignores the end shift after switching to a single shift', id => {
        showOverlay();
        click('separateShiftCheck');
        enterTime('shiftStartTime', '5000');
        enterTime('shiftEndTime', '6000');
        click('separateShiftCheck');
        pasteTime('shiftStartTime', '2000');
        click(id);
        expectShift(id, 2000, 2000);
    });

    it.each(applyIds)('%s uses pasted values in a new overlay with sticky separate shifts', id => {
        StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.Session });
        showOverlay();
        click('separateShiftCheck');
        separateInputs.forEach(input => enterTime(input, '5000'));
        document.body.innerHTML = '';

        showOverlay();
        expect(document.getElementById('shiftEndTime').classList.contains('hidden')).toBe(false);
        pasteTime('shiftStartTime', '2000');
        pasteTime('shiftEndTime', '3000');
        click(id);
        expectShift(id, 2000, 3000);
    });

    it('updates the validity of the input', () => {
        showOverlay();
        pasteTime('shiftStartTime', 'abc');
        expect(badInput('shiftStartTime')).toBe(true);
        pasteTime('shiftStartTime', '2000');
        expect(badInput('shiftStartTime')).toBe(false);

        click('separateShiftCheck');
        pasteTime('shiftEndTime', 'abc');
        expect(badInput('shiftStartTime')).toBe(false);
        expect(badInput('shiftEndTime')).toBe(true);
    });

    it('updates the customization table', async () => {
        await showTable();
        pasteTime('shiftStartTime', '2000');
        await vi.advanceTimersByTimeAsync(250);
        expect(newTimes()).toEqual(['00:12.000', '00:22.000']);

        click('separateShiftCheck');
        pasteTime('shiftEndTime', '3000');
        await vi.advanceTimersByTimeAsync(250);
        expect(newTimes()).toEqual(['00:12.000', '00:23.000']);
    });

    it('updates the customization table immediately after pressing enter', async () => {
        await showTable();
        enterTime('shiftStartTime', '2000');
        expect(newTimes()).toEqual(['00:11.000', '00:21.000']);
        document.getElementById('shiftStartTime').dispatchEvent(new KeyboardEvent('keyup', { key : 'Enter', bubbles : true }));
        expect(newTimes()).toEqual(['00:12.000', '00:22.000']);
    });

    // Regardless of how the value changed, table updates are delayed, so make sure
    // the error state is correct if the shift is applied before the update.
    describe.each([['typed', enterTime], ['pasted', pasteTime]])('with a pending table update (%s)', (_name, setTime) => {
        it.each([[cutoffShift, /^cutoff$/], [errorShift, /^error$/]])('does not apply a shift of %s', async (shift, expectedMessage) => {
            await showTable();
            setTime('shiftStartTime', shift);
            click('shiftApply');
            expect(ServerCommands.shift).not.toHaveBeenCalled();
            expect(message()).toMatch(expectedMessage);
        });

        it('ignores markers that are out of bounds when forcing the shift', async () => {
            await showTable();
            setTime('shiftStartTime', errorShift);
            click('shiftForceApplyMain');
            expectShift('shiftForceApplyMain', 95_000, 95_000, [marker.id]);
        });

        it.each(applyIds)('%s includes markers that are no longer out of bounds', async id => {
            await showTable();
            enterTime('shiftStartTime', errorShift);
            await vi.advanceTimersByTimeAsync(250);
            setTime('shiftStartTime', '2000');
            click(id);
            expectShift(id, 2000, 2000);
        });
    });
});

describe('BulkShiftOverlay warning messages', () => {
    const marker = (id, parentId, start, end) =>
        ({ id : id, parentId : parentId, seasonId : 2, showId : 1, start : start, end : end, markerType : 'intro' });
    const episode = (metadataId, index, duration) => ({ metadataId : metadataId, seasonIndex : 1, index : index, duration : duration });

    // Two unlinked episodes. Shifting by 85 seconds cuts off the first marker and moves the second completely out of bounds.
    const longEpisode = episode(10, 1, 100_000);
    const shortEpisode = episode(11, 2, 30_000);

    const click = id => document.getElementById(id).click();
    const message = () => document.getElementById('resolveShiftMessage').getAttribute('data-shift-resolve-message');

    /**
     * Show a new overlay with a customization table containing the given markers.
     * @param {object[]} allMarkers
     * @param {object[]} episodes */
    const showTable = async (allMarkers, episodes) => {
        new BulkShiftOverlay({ metadataId : 1, title : 'Show' }).show(document.body);
        enterTime('shiftStartTime', '1000');
        ServerCommands.shift.mockResolvedValueOnce({
            applied : false,
            conflict : true,
            overflow : false,
            allMarkers : allMarkers,
            episodeData : Object.fromEntries(episodes.map(e => [e.metadataId, e])),
        });

        click('shiftApply');
        await vi.advanceTimersByTimeAsync(250);
        ServerCommands.shift.mockClear();
    };

    beforeEach(() => {
        vi.useFakeTimers();
        ServerCommands.shift.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('only mentions cut off markers if no markers are out of bounds', async () => {
        await showTable([marker(1, 10, 10_000, 20_000)], [longEpisode]);
        enterTime('shiftStartTime', '85000');
        click('shiftApply');
        expect(ServerCommands.shift).not.toHaveBeenCalled();
        expect(message()).toBe('cutoff');
    });

    it('mentions ignored markers if some markers are cut off and others are out of bounds', async () => {
        await showTable([marker(1, 10, 10_000, 20_000), marker(2, 11, 10_000, 20_000)], [longEpisode, shortEpisode]);
        enterTime('shiftStartTime', '85000');
        click('shiftApply');
        expect(ServerCommands.shift).not.toHaveBeenCalled();
        expect(message()).toBe('cutoffPlus');
    });

    it('mentions ignored markers with unresolved conflicts if markers are out of bounds', async () => {
        // The first episode has unresolved linked markers, and the second has a marker that will be out of bounds.
        await showTable(
            [marker(1, 10, 10_000, 20_000), marker(2, 10, 30_000, 40_000), marker(3, 11, 10_000, 20_000)],
            [longEpisode, shortEpisode]);
        expect(message()).toBe('unresolved');
        enterTime('shiftStartTime', '50000');
        click('shiftApply');
        expect(ServerCommands.shift).not.toHaveBeenCalled();
        expect(message()).toBe('unresolvedPlus');
    });
});

describe('BulkShiftOverlay customize failures', () => {
    const marker = { id : 5, parentId : 10, seasonId : 2, showId : 1, start : 10_000, end : 20_000, markerType : 'intro' };
    const checkResult = {
        applied : false,
        conflict : false,
        overflow : false,
        allMarkers : [marker],
        episodeData : { 10 : { metadataId : 10, seasonIndex : 1, index : 1, duration : 100_000 } },
    };

    const flush = () => new Promise(r => { setTimeout(r); });

    /** @type {HTMLElement} */
    let focusBack;
    beforeEach(() => {
        document.body.innerHTML = '';
        focusBack = document.body.appendChild(document.createElement('button'));
        Overlay.show.mockClear();
        ServerCommands.checkShift.mockReset();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** Verify that an error overlay is shown, and that dismissing it reshows the bulk shift overlay with the original focus target. */
    const expectErrorOverlay = () => {
        expect(Overlay.show).toHaveBeenCalledOnce();
        const showSpy = vi.spyOn(BulkShiftOverlay.prototype, 'show');
        Overlay.show.mock.calls[0][2]();
        expect(showSpy).toHaveBeenCalledExactlyOnceWith(focusBack);
    };

    it('shows an error if the customize request fails', async () => {
        new BulkShiftOverlay({ metadataId : 1, title : 'Show' }).show(focusBack);
        ServerCommands.checkShift.mockRejectedValueOnce(new Error('Request failed'));
        $customize().click();
        await flush();
        expect(ServerCommands.checkShift).toHaveBeenCalledOnce();
        expectErrorOverlay();
    });

    it('shows an error if refreshing the table after changing the marker type fails', async () => {
        new BulkShiftOverlay({ metadataId : 1, title : 'Show' }).show(focusBack);
        ServerCommands.checkShift.mockResolvedValueOnce(checkResult);
        $customize().click();
        await flush();
        expect(Overlay.show).not.toHaveBeenCalled();

        ServerCommands.checkShift.mockRejectedValueOnce(new Error('Request failed'));
        const select = document.getElementById('markerTypeSelect');
        select.value = select.options[1].value;
        select.dispatchEvent(new Event('change'));
        await flush();
        expectErrorOverlay();
    });
});

/** Find the Customize button. */
function $customize() {
    return [...document.querySelectorAll('#bulkActionButtons .buttonText')].find(b => b.textContent === 'Customize').parentElement;
}
