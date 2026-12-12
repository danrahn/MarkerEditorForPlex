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
    getSvgIcon : icon => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('data-icon', icon);
        return svg;
    },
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

import { BulkAddStickySettings, StickySettingsBase } from '../../Client/Script/StickySettings/index.js';
import BulkAddOverlay from '../../Client/Script/BulkAddOverlay.js';
import { BulkMarkerResolveType } from '../../Shared/PlexTypes.js';
import Icons from '../../Client/Script/Icons.js';
import { msToHms } from '../../Client/Script/Common.js';
import Overlay from '../../Client/Script/Overlay.js';
import { ServerCommands } from '../../Client/Script/Commands.js';
import { StickySettingsType } from '../../Client/Script/StickySettings/StickySettingsTypes.js';
import { TableElements } from '../../Client/Script/MarkerTable/index.js';
import Tooltip from '../../Client/Script/Tooltip.js';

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

/**
 * Build the dry-run response where the first episode has the given existing markers.
 * @param {{start: number, end: number}[]} markers */
function dryRunWithMarkers(markers) {
    const response = dryRunResponse();
    response.episodeMap[EpisodeIds[0]].existingMarkers = markers.map((m, i) => (
        { id : 100 + i, index : i, start : m.start, end : m.end, markerType : 'intro' }));
    return response;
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

/** Build a chapter response where every episode has a single chapter. */
const chapterResponse = () => Object.fromEntries(EpisodeIds.map(id => [id, [{ name : 'Intro', start : 0, end : 5000, index : 0 }]]));

/** The icon currently displayed in the button with the given id. */
const buttonIcon = id => byId(id).querySelector('svg').getAttribute('data-icon');

/** The start and end text of the first episode's row in the customization table. */
const firstRowTimes = () => {
    const row = customizeTable().querySelector('tbody tr');
    return [row.children[3].innerText, row.children[4].innerText];
};

/** Set the Apply Action dropdown to the given resolve type. */
const setApplyType = async resolveType => {
    byId('applyTypeSelect').value = resolveType;
    byId('applyTypeSelect').dispatchEvent(new Event('change'));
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

    it('extends the merge preview when the new marker ends inside an existing marker', async () => {
        ServerCommands.checkBulkAdd.mockResolvedValue(dryRunWithMarkers([{ start : 60000, end : 90000 }]));
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await setApplyType(BulkMarkerResolveType.Merge);
        await typeInto('addStart', '30000');
        await typeInto('addEnd', '70000');
        await click('bulkAddCustomize');
        expect(firstRowTimes()).toEqual([msToHms(30000), msToHms(90000)]);
    });

    it('extends the merge preview through a chain of overlapping existing markers', async () => {
        ServerCommands.checkBulkAdd.mockResolvedValue(dryRunWithMarkers([
            { start : 60000, end : 90000 },
            { start : 85000, end : 120000 },
            { start : 120000, end : 150000 },
            { start : 200000, end : 210000 },
        ]));

        new BulkAddOverlay({ metadataId : ShowId }).show();
        await setApplyType(BulkMarkerResolveType.Merge);
        await typeInto('addStart', '30000');
        await typeInto('addEnd', '70000');
        await click('bulkAddCustomize');
        expect(firstRowTimes()).toEqual([msToHms(30000), msToHms(150000)]);
    });

    it('builds customization rows with the start time in the start column', async () => {
        const timeData = vi.spyOn(TableElements, 'timeData');
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await typeInto('addStart', '30000');
        await typeInto('addEnd', '70000');
        await click('bulkAddCustomize');
        expect(timeData).toHaveBeenCalledWith(30000);
        expect(timeData).toHaveBeenCalledWith(70000);
    });

    it.each([
        ['succeeds', (resolve, _reject) => resolve({ applied : false }), 0],
        ['fails', (_resolve, reject) => reject(new Error('Request failed')), 1],
    ])('shows the loading icon until an advanced expression bulk add %s', async (_, finish, errorCount) => {
        let resolveAdd, rejectAdd;
        vi.spyOn(ServerCommands, 'bulkAddCustom').mockReturnValue(new Promise((res, rej) => {
            resolveAdd = res;
            rejectAdd = rej;
        }));

        ServerCommands.checkBulkAdd.mockResolvedValue(dryRunWithMarkers([{ start : 10000, end : 20000 }]));
        new BulkAddOverlay({ metadataId : ShowId }).show();
        await typeInto('addStart', '=M1E');
        await typeInto('addEnd', '70000');
        await click('bulkAddApply');
        expect(ServerCommands.bulkAddCustom).toHaveBeenCalledOnce();
        expect(buttonIcon('bulkAddApply')).toBe(Icons.Loading);

        finish(resolveAdd, rejectAdd);
        await flush(1000);
        expect(Overlay.show).toHaveBeenCalledTimes(errorCount);
        expect(buttonIcon('bulkAddApply')).toBe(Icons.Confirm);
    });

    describe('ignores Apply clicks while a bulk add is in progress', () => {
        let finishAdd;

        /** Make the given bulk add command wait until finishAdd is called with 'resolve' or 'reject'. */
        const pendingAdd = command => vi.spyOn(ServerCommands, command).mockImplementation(() => new Promise((res, rej) => {
            finishAdd = result => (result === 'reject' ? rej(new Error('Request failed')) : res({ applied : false }));
        }));

        const setupPlain = async () => {
            pendingAdd('bulkAdd');
            await typeInto('addStart', '1000');
            await typeInto('addEnd', '2000');
            return ServerCommands.bulkAdd;
        };

        const setupAdvanced = async () => {
            ServerCommands.checkBulkAdd.mockResolvedValue(dryRunWithMarkers([{ start : 10000, end : 20000 }]));
            pendingAdd('bulkAddCustom');
            await typeInto('addStart', '=M1E');
            await typeInto('addEnd', '70000');
            return ServerCommands.bulkAddCustom;
        };

        const setupChapters = async () => {
            pendingAdd('bulkAddCustom');

            // Chapter mode is kept when the dialog is reshown.
            if (byId('chapterZone').classList.contains('hidden')) {
                await click('switchInputMethod');
            }

            expect(byId('chapterZone').classList.contains('hidden')).toBe(false);
            return ServerCommands.bulkAddCustom;
        };

        beforeEach(() => {
            ServerCommands.getChapters.mockResolvedValue(chapterResponse());
        });

        afterEach(() => {
            StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.None });
        });

        const setups = { plain : setupPlain, 'advanced expression' : setupAdvanced, chapter : setupChapters };

        it.each([
            ['plain', 'resolve'],
            ['plain', 'reject'],
            ['advanced expression', 'resolve'],
            ['advanced expression', 'reject'],
            ['chapter', 'resolve'],
            ['chapter', 'reject'],
        ])('in %s mode until the request completes (%s)', async (mode, result) => {
            const setup = setups[mode];
            const overlay = new BulkAddOverlay({ metadataId : ShowId });
            overlay.show();
            await flush();
            const command = await setup();
            await click('bulkAddApply');
            await click('bulkAddApply');
            expect(command).toHaveBeenCalledOnce();

            finishAdd(result);
            await flush(1000);
            if (result === 'reject') {
                // The error overlay replaces the dialog, and dismissing it shows the dialog again.
                expect(Overlay.show).toHaveBeenCalledOnce();
                Overlay.show.mock.lastCall[2]();
                await flush();
                await setup();
            }

            await click('bulkAddApply');
            expect(command).toHaveBeenCalledTimes(2);
        });
    });

    it.each([
        ['an apply', async () => {
            await typeInto('addStart', '1000');
            await typeInto('addEnd', '2000');
            await click('bulkAddApply');
        }],
        ['a bulk add check', async () => {
            ServerCommands.checkBulkAdd.mockRejectedValue(new Error('Request failed'));
            await click('bulkAddCustomize');
        }],
    ])('keeps the original focusBack element when reshowing after %s fails', async (_, fail) => {
        const build = vi.spyOn(Overlay, 'build');
        const focusBack = document.createElement('button');
        new BulkAddOverlay({ metadataId : ShowId }).show(focusBack);
        await flush();
        await fail();
        expect(Overlay.show).toHaveBeenCalledOnce();

        // The OK button passes its click event to the dismiss callback.
        Overlay.show.mock.lastCall[2](new MouseEvent('click'));
        await flush();
        expect(build).toHaveBeenCalledTimes(2);
        expect(build.mock.lastCall[0].focusBack).toBe(focusBack);
    });

    it('keeps the chapter error tooltip without throwing when chapter data cannot be retrieved', async () => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
            ServerCommands.getChapters.mockRejectedValue(new Error('Request failed'));
            const setText = vi.spyOn(Tooltip, 'setText');
            new BulkAddOverlay({ metadataId : ShowId }).show();
            await flush();

            // Unhandled rejections are only reported after a real macrotask.
            vi.useRealTimers();
            await new Promise(r => { setTimeout(r, 0); });
            expect(unhandled).not.toHaveBeenCalled();
            expect(setText.mock.lastCall[1]).toBe('Unable to get chapter data, chapter mode unavailable');
            expect(byId('switchInputMethod').classList.contains('disabled')).toBe(true);
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    describe('when the dialog is dismissed while a request is in flight', () => {
        let finishCheck;

        /** Simulate Overlay.dismiss removing the dialog from the document. */
        const dismiss = () => document.body.replaceChildren();

        /** Make the bulk add check wait until finishCheck is called with 'resolve' or 'reject'. */
        const pendingCheck = () => new Promise((res, rej) => {
            finishCheck = result => (result === 'reject' ? rej(new Error('Request failed')) : res(dryRunResponse()));
        });

        beforeEach(() => {
            ServerCommands.checkBulkAdd.mockImplementation(pendingCheck);
        });

        afterEach(() => {
            StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.None });
        });

        it.each(['resolve', 'reject'])('does not show an error after a customize check completes (%s)', async result => {
            const overlay = new BulkAddOverlay({ metadataId : ShowId });
            overlay.show();
            await click('bulkAddCustomize');
            expect(ServerCommands.checkBulkAdd).toHaveBeenCalledOnce();
            dismiss();

            finishCheck(result);
            await flush(5000);
            expect(Overlay.show).not.toHaveBeenCalled();
            expect(overlay.table()).toBeUndefined();
        });

        it.each(['resolve', 'reject'])('does not show an error after a sticky chapter mode check completes (%s)', async result => {
            StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.Session });
            new BulkAddStickySettings().setChapterMode(true);
            ServerCommands.getChapters.mockResolvedValue(chapterResponse());
            new BulkAddOverlay({ metadataId : ShowId }).show();
            await flush();
            expect(ServerCommands.checkBulkAdd).toHaveBeenCalledOnce();
            dismiss();

            finishCheck(result);
            await flush(5000);
            expect(Overlay.show).not.toHaveBeenCalled();
        });

        it('does not start a check after chapter data comes in', async () => {
            StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.Session });
            new BulkAddStickySettings().setChapterMode(true);
            let resolveChapters;
            ServerCommands.getChapters.mockReturnValue(new Promise(r => { resolveChapters = r; }));
            new BulkAddOverlay({ metadataId : ShowId }).show();
            await flush();
            dismiss();

            resolveChapters(chapterResponse());
            await flush(5000);
            expect(ServerCommands.checkBulkAdd).not.toHaveBeenCalled();
            expect(Overlay.show).not.toHaveBeenCalled();
        });
    });

    describe('when the bulk add check fails', () => {
        beforeEach(() => {
            ServerCommands.checkBulkAdd.mockRejectedValue(new Error('Request failed'));
            ServerCommands.getChapters.mockResolvedValue(chapterResponse());
            StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.Session });
        });

        afterEach(() => {
            StickySettingsBase.onStickyTypeChange({ detail : StickySettingsType.None });
        });

        it('does not switch to chapter mode', async () => {
            new BulkAddOverlay({ metadataId : ShowId }).show();
            await flush();
            await click('switchInputMethod');
            expect(Overlay.show).toHaveBeenCalledOnce();
            expect(byId('timeZone').classList.contains('hidden')).toBe(false);
            expect(byId('chapterZone').classList.contains('hidden')).toBe(true);
            expect(new BulkAddStickySettings().chapterMode()).toBe(false);
        });

        it('does not build a customization table', async () => {
            const overlay = new BulkAddOverlay({ metadataId : ShowId });
            overlay.show();
            await click('bulkAddCustomize');
            expect(Overlay.show).toHaveBeenCalledOnce();
            expect(overlay.table()).toBeUndefined();
            expect(customizeTable()).toBeNull();
        });
    });
});
