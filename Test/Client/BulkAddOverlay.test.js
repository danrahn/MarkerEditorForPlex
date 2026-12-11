import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animateOpacity : () => Promise.resolve(),
    flashBackground : () => Promise.resolve(),
    slideDown : () => Promise.resolve(),
    slideUp : () => Promise.resolve(),
}));

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        addDismissEvent : vi.fn(),
        build : (_options, ...children) => document.body.replaceChildren(...children),
        dismiss : vi.fn(),
        get : () => document.body,
        show : vi.fn(),
        showing : () => true,
    },
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

vi.mock('../../Client/Script/Toast.js', () => ({
    Toast : class {
        changeType() {}
        setMessage() {}
        show() {}
        showSimple() {}
    },
    ToastType : {},
}));

import BulkAddOverlay from '../../Client/Script/BulkAddOverlay.js';
import Overlay from '../../Client/Script/Overlay.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

const ShowId = 1;
const EpisodeIds = [10, 11];

/** Build the dry-run response for a show with two episodes that have no markers. */
function dryRunResponse() {
    const episodeMap = {};
    for (const [i, id] of EpisodeIds.entries()) {
        episodeMap[id] = {
            episodeData : { metadataId : id, title : `Episode ${i + 1}`, seasonIndex : 1, index : i + 1, duration : 600000 },
            existingMarkers : [],
        };
    }

    return { applied : false, episodeMap : episodeMap };
}

const byId = id => document.getElementById(id);
const customizeTable = () => byId('bulkActionCustomizeTable');

/** Run any pending async work that's unblocked within `ms` milliseconds. */
const flush = (ms=0) => vi.advanceTimersByTimeAsync(ms);

const click = async id => {
    byId(id).click();
    await flush();
};

const typeInto = async (id, value) => {
    byId(id).value = value;
    byId(id).dispatchEvent(new KeyboardEvent('keyup', { key : value.at(-1) }));
    await flush();
};

/** Press a time input shortcut key with the cursor at the end of the given input. */
const pressShortcut = async (id, key) => {
    const input = byId(id);
    input.setSelectionRange(input.value.length, input.value.length);
    for (const type of ['keydown', 'keyup']) {
        input.dispatchEvent(new KeyboardEvent(type, { key : key, bubbles : true, cancelable : true }));
    }

    await flush();
};

/** Apply plain timestamps, expecting the request to fail, and dismiss the resulting error. */
const failApplyAndDismissError = async () => {
    await typeInto('addStart', '1000');
    await typeInto('addEnd', '2000');
    await click('bulkAddApply');
    expect(ServerCommands.bulkAdd).toHaveBeenCalledOnce();
    expect(Overlay.show).toHaveBeenCalledOnce();
    const dismissError = Overlay.show.mock.lastCall[2];
    dismissError();
    await flush();
};

/** The start and end times that were sent in the most recent bulk add request. */
const lastTimes = () => ServerCommands.bulkAdd.mock.lastCall.slice(2, 4);

/** The list of episodes to skip that was sent in the most recent bulk add request. */
const lastIgnored = () => ServerCommands.bulkAdd.mock.lastCall[5] ?? [];

describe('BulkAddOverlay', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.spyOn(ServerCommands, 'bulkAdd').mockRejectedValue(new Error('Request failed'));
        vi.spyOn(ServerCommands, 'checkBulkAdd').mockImplementation(() => Promise.resolve(dryRunResponse()));
        vi.spyOn(ServerCommands, 'getChapters').mockResolvedValue(Object.fromEntries(EpisodeIds.map(id => [id, []])));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('does not skip previously unchecked episodes after a failed request reshows the dialog', async () => {
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await flush();
        await click('bulkAddCustomize');
        await click(`mid_check_${EpisodeIds[0]}`);
        await failApplyAndDismissError();
        expect(lastIgnored()).toEqual([EpisodeIds[0]]);

        // Nothing indicates that the episode was unchecked, so it shouldn't be ignored.
        expect(customizeTable()).toBeNull();
        await typeInto('addStart', '1000');
        await typeInto('addEnd', '2000');
        await click('bulkAddApply');
        expect(ServerCommands.bulkAdd).toHaveBeenCalledTimes(2);
        expect(lastIgnored()).toEqual([]);
    });

    it('distinguishes 0 from the end of the episode when adjusting a millisecond input', async () => {
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await typeInto('addStart', '0');
        await typeInto('addEnd', '5000');

        // Adjusting from positive to negative stops at 0, then -0.
        await pressShortcut('addEnd', '-');
        expect(byId('addEnd').value).toBe('0');
        await pressShortcut('addEnd', '-');
        expect(byId('addEnd').value).toBe('-0');
        await click('bulkAddApply');
        expect(lastTimes()).toEqual([0, '-0']);
    });

    it('uses 0 if an input that was adjusted to the end of the episode is changed back', async () => {
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await typeInto('addStart', '0');
        await typeInto('addEnd', '0');
        await pressShortcut('addEnd', '-');
        await typeInto('addEnd', '0');
        await click('bulkAddApply');
        expect(lastTimes()).toEqual([0, 0]);
    });

    it.each(['-0', '-0:00'])('does not treat a start time of %s as the start of the episode', async start => {
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await typeInto('addStart', start);
        await typeInto('addEnd', '5000');
        await click('bulkAddApply');
        expect(lastTimes()).toEqual(['-0', 5000]);
    });

    it('abandons a customization table that is waiting for chapter data when the dialog is reshown', async () => {
        let resolveChapters;
        ServerCommands.getChapters.mockReturnValue(new Promise(r => { resolveChapters = r; }));
        new BulkAddOverlay({ metadataId : ShowId }).show();

        // Advanced expressions load the customization table, which waits for chapter data.
        await typeInto('addStart', '=M1S');
        expect(ServerCommands.checkBulkAdd).toHaveBeenCalledOnce();
        expect(customizeTable()).toBeNull();
        await failApplyAndDismissError();

        resolveChapters(Object.fromEntries(EpisodeIds.map(id => [id, []])));
        await flush(1000);
        expect(customizeTable()).toBeNull();
        expect(Overlay.show).toHaveBeenCalledOnce();
    });
});
