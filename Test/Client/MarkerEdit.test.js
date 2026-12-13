import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animateOpacity : vi.fn(),
    slideDown : vi.fn(),
    slideUp : vi.fn(),
}));

vi.mock('../../Client/Script/ClientSettings.js', () => ({
    ClientSettings : {
        useThumbnails : vi.fn(),
        collapseThumbnails : () => false,
        autoLoadThumbnails : () => false,
    },
}));

vi.mock('../../Client/Script/Commands.js', () => ({
    ServerCommands : { add : vi.fn(), edit : vi.fn() },
}));

vi.mock('../../Client/Script/ErrorHandling.js', () => ({
    errorResponseOverlay : vi.fn(),
    errorToast : vi.fn(),
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

vi.mock('../../Client/Script/Tooltip.js', () => ({
    default : {
        clearStaleTooltips : vi.fn(),
        dismiss : vi.fn(),
        onScroll : vi.fn(),
        removeTooltip : vi.fn(),
        setText : vi.fn(),
        setTooltip : vi.fn(),
    },
    TooltipTextSize : {},
}));

import { animateOpacity, slideUp } from '../../Client/Script/AnimationHelpers.js';
import { errorResponseOverlay, errorToast } from '../../Client/Script/ErrorHandling.js';
import { Attributes } from '../../Client/Script/DataAttributes.js';
import { BulkMarkerResolveType } from '../../Shared/PlexTypes.js';
import { ClientSettings } from '../../Client/Script/ClientSettings.js';
import { ExistingMarkerRow } from '../../Client/Script/MarkerTable/MarkerTableRow.js';
import { MarkerAddStickySettings } from '../../Client/Script/StickySettings/index.js';
import { MarkerEdit } from '../../Client/Script/MarkerTable/MarkerEdit.js';
import { MarkerTable } from '../../Client/Script/MarkerTable/MarkerTable.js';
import { MarkerType } from '../../Shared/MarkerType.js';
import { msToHms } from '../../Client/Script/Common.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

/**
 * Create a minimal in-progress marker add, attached to the document.
 * @returns {MarkerEdit} */
function createEdit() {
    const row = document.createElement('tr');
    for (let i = 0; i < 5; ++i) {
        row.appendChild(document.createElement('td'));
    }

    document.body.appendChild(row);

    const mediaItem = {
        duration : 600000,
        markerTable : () => ({
            markers : () => [],
            chapters : () => [],
        }),
    };

    const edit = new MarkerEdit({
        row : () => row,
        forAdd : () => true,
        baseItemRow : () => ({ mediaItem : () => mediaItem }),
    }, [] /*chapters*/);

    edit.onEdit(false /*startInChapterMode*/);
    return edit;
}

describe('MarkerEdit marker type shortcuts', () => {
    /** @type {MarkerEdit} */
    let edit;
    let setSticky;

    const markerType = () => document.querySelector('.inlineMarkerType').value;
    const press = (input, key, modifiers={}) => input.dispatchEvent(
        new KeyboardEvent('keydown', { key : key, bubbles : true, cancelable : true, ...modifiers }));

    beforeEach(() => {
        setSticky = vi.spyOn(MarkerAddStickySettings.prototype, 'setMarkerType');
        edit = createEdit();
        expect(markerType()).toBe(MarkerType.Intro);
    });

    it.each([['a', MarkerType.Ad], ['c', MarkerType.Credits]])('changes the marker type with "%s"', (key, expected) => {
        press(edit.startInput().input(), key);
        expect(markerType()).toBe(expected);
        expect(setSticky).toHaveBeenCalledWith(expected);
    });

    it.each(['metaKey', 'ctrlKey', 'altKey', 'shiftKey'])('ignores shortcuts when %s is pressed', modifier => {
        for (const input of [edit.startInput().input(), edit.endInput().input()]) {
            for (const key of ['a', 'c']) {
                press(input, key, { [modifier] : true });
                expect(markerType()).toBe(MarkerType.Intro);
            }
        }

        expect(setSticky).not.toHaveBeenCalled();
    });
});

describe('MarkerEdit repeated confirmation', () => {
    const markerId = 100;
    const request = { add : ServerCommands.add, edit : ServerCommands.edit };

    /** @type {MarkerTable} */
    let table;

    /** If set, animations don't complete until this is resolved. */
    let fade;

    const navTarget = name => document.querySelector(`[${Attributes.TableNav}="${name}"]`);
    const timeInput = end => document.querySelector(`.timeInput${end ? 'End' : 'Start'}`);
    const inSession = () => !!document.querySelector('.inlineMarkerType');

    /** Let all pending promise callbacks run. Requests and animations are mocked, so nothing else needs to be waited on. */
    const flush = () => new Promise(r => { setTimeout(r); });

    /** Press and release Enter. */
    const enter = (target, modifiers={}) => {
        for (const type of ['keydown', 'keyup']) {
            target.dispatchEvent(new KeyboardEvent(type, { key : 'Enter', bubbles : true, cancelable : true, ...modifiers }));
        }
    };

    /** All the different ways to confirm a marker add/edit. */
    const confirmBy = {
        click : () => navTarget('edit-confirm').click(),
        Enter : () => enter(navTarget('edit-confirm')),
        'Ctrl+Enter' : () => enter(timeInput(false /*end*/), { ctrlKey : true }),
        'Shift+Enter' : () => enter(timeInput(true /*end*/), { shiftKey : true }),
    };

    /** All the different ways to cancel a marker add/edit. */
    const cancelBy = {
        click : () => navTarget('edit-cancel').click(),
        Escape : () => timeInput(false /*end*/).dispatchEvent(new KeyboardEvent('keydown', { key : 'Escape', bubbles : true })),
    };

    /** Attempt to confirm the current add/edit in every way possible. */
    const tryConfirmAll = () => {
        for (const confirm of Object.values(confirmBy)) {
            confirm();
        }

        return flush();
    };

    const variants = ['standard', 'thumbnails', 'chapters'];
    const sessions = ['add', 'edit'].flatMap(operation => variants.map(variant => [operation, variant]));
    const confirmSessions = sessions.flatMap(session => Object.keys(confirmBy).map(confirm => [...session, confirm]));
    const cancelSessions = sessions.flatMap(session => Object.keys(cancelBy).map(cancel => [...session, cancel]));

    /** The parent row of the current marker table. */
    let parentRow;

    /**
     * Create a marker table with a single marker, plus any additional markers given.
     * @param {string} variant
     * @param {object[]} [additionalMarkers=[]] */
    const createTable = (variant, additionalMarkers=[]) => {
        const thumbnails = variant === 'thumbnails';
        ClientSettings.useThumbnails.mockReturnValue(thumbnails);

        const mediaItem = { duration : 600000, metadataId : 1, hasThumbnails : thumbnails, markerTable : () => table };
        parentRow = { baseItem : () => mediaItem, mediaItem : () => mediaItem, updateMarkerBreakdown : vi.fn() };
        const marker = { id : markerId, start : 60000, end : 120000, markerType : MarkerType.Intro, createDate : 0, modifiedDate : null };
        const chapters = [{ name : 'One', start : 0, end : 30000 }, { name : 'Two', start : 65000, end : 125000 }];
        table = MarkerTable.CreateMarkerTable([marker, ...additionalMarkers], parentRow, variant === 'chapters' ? chapters : []);
        document.body.appendChild(table.table());
    };

    const enterTimes = (start, end) => {
        timeInput(false /*end*/).value = start;
        timeInput(true /*end*/).value = end;
    };

    /** The values initially entered by startSession. */
    const initialTimes = { add : [0, 30000], edit : [65000, 125000] };

    /** Start a new session with valid values. */
    const startSession = (operation, variant) => {
        const chapterMode = variant === 'chapters';
        navTarget(operation === 'add' ? 'new-marker' : 'edit').dispatchEvent(new MouseEvent('click', { shiftKey : chapterMode }));
        expect(inSession()).toBe(true);
        if (!chapterMode) { // Chapter mode will automatically set these values.
            enterTimes(...initialTimes[operation]);
        }
    };

    /** Keep the next add/edit request pending until it's explicitly completed. */
    const deferRequest = operation => {
        const deferred = Promise.withResolvers();
        request[operation].mockReturnValueOnce(deferred.promise);
        return deferred;
    };

    /** The server's response to the most recent add/edit request. */
    const response = operation => {
        const [markerType, id, start, end] = request[operation].mock.lastCall;
        const newId = operation === 'add' ? markerId + 1 : id;
        return { id : newId, start : start, end : end, markerType : markerType, createDate : 0, modifiedDate : null };
    };

    /** Verify that the marker was added/edited exactly once, without any errors. */
    const verifySuccess = (operation, start, end) => {
        expect(inSession()).toBe(false);
        expect(errorResponseOverlay).not.toHaveBeenCalled();
        const markers = table.markers().map(m => [m.start, m.end]);
        expect(markers).toEqual(operation === 'add' ? [[start, end], [60000, 120000]] : [[start, end]]);
        expect(document.querySelectorAll(`[${Attributes.TableNav}="edit"]`).length).toBe(markers.length);
    };

    beforeEach(() => {
        fade = null;
        for (const mock of [ServerCommands.add, ServerCommands.edit, errorResponseOverlay, errorToast]) {
            mock.mockReset();
        }

        const finish = async callback => {
            await fade?.promise;
            await callback?.();
        };

        animateOpacity.mockImplementation((_ele, _start, _end, _options, callback) => finish(callback));
        slideUp.mockImplementation((_ele, _options, callback) => finish(callback));
    });

    it.each(confirmSessions)('%s (%s): ignores additional attempts after a pending %s', async (operation, variant, confirm) => {
        createTable(variant);
        startSession(operation, variant);
        const deferred = deferRequest(operation);
        confirmBy[confirm]();
        confirmBy[confirm](); // Immediate double-click/keypress
        await tryConfirmAll();
        expect(request[operation]).toHaveBeenCalledOnce();

        deferred.resolve(response(operation));
        await flush();
        expect(request[operation]).toHaveBeenCalledOnce();
        verifySuccess(operation, ...initialTimes[operation]);
    });

    it.each(confirmSessions)('%s (%s): ignores additional attempts while fading out after a successful %s',
        async (operation, variant, confirm) => {
            createTable(variant);
            startSession(operation, variant);
            const deferred = deferRequest(operation);
            confirmBy[confirm]();
            fade = Promise.withResolvers();
            deferred.resolve(response(operation));
            await flush();
            expect(inSession()).toBe(true);
            await tryConfirmAll();
            expect(request[operation]).toHaveBeenCalledOnce();

            fade.resolve();
            await flush();
            expect(request[operation]).toHaveBeenCalledOnce();
            verifySuccess(operation, ...initialTimes[operation]);
        });

    it.each(sessions)('%s (%s): does not validate ignored attempts', async (operation, variant) => {
        createTable(variant);
        startSession(operation, variant);
        deferRequest(operation);
        confirmBy.click();
        enterTimes('abc', '');
        await tryConfirmAll();
        expect(errorToast).not.toHaveBeenCalled();
    });

    it.each(confirmSessions)('%s (%s): allows another %s after invalid times', async (operation, variant, confirm) => {
        createTable(variant);
        startSession(operation, variant);
        enterTimes('abc', '');
        confirmBy[confirm]();
        await flush();
        expect(errorToast).toHaveBeenCalledOnce();
        expect(request[operation]).not.toHaveBeenCalled();

        enterTimes('1000', '2000');
        const deferred = deferRequest(operation);
        confirmBy[confirm]();
        expect(request[operation]).toHaveBeenCalledOnce();
        deferred.resolve(response(operation));
        await flush();
        verifySuccess(operation, 1000, 2000);
    });

    it.each(confirmSessions)('%s (%s): allows another %s after a failed request', async (operation, variant, confirm) => {
        createTable(variant);
        startSession(operation, variant);
        for (let attempt = 1; attempt <= 2; ++attempt) {
            const failure = deferRequest(operation);
            confirmBy[confirm]();
            failure.reject(new Error('Request failed'));
            await flush();
            expect(request[operation]).toHaveBeenCalledTimes(attempt);
            expect(errorResponseOverlay).toHaveBeenCalledTimes(attempt);

            // Failing to add a marker leaves the current session open, but failing to edit a marker closes it.
            expect(inSession()).toBe(operation === 'add');
            if (operation === 'edit') {
                startSession(operation, variant);
            }
        }

        // Duplicate requests are still ignored when retrying.
        errorResponseOverlay.mockClear();
        const deferred = deferRequest(operation);
        confirmBy[confirm]();
        await tryConfirmAll();
        expect(request[operation]).toHaveBeenCalledTimes(3);
        deferred.resolve(response(operation));
        await flush();
        verifySuccess(operation, ...initialTimes[operation]);
    });

    it.each(variants)('edit (%s): ignores additional attempts while fading out after failure', async variant => {
        createTable(variant);
        startSession('edit', variant);
        const failure = deferRequest('edit');
        confirmBy.click();
        fade = Promise.withResolvers();
        failure.reject(new Error('Request failed'));
        await flush();
        expect(inSession()).toBe(true);
        await tryConfirmAll();
        expect(ServerCommands.edit).toHaveBeenCalledOnce();
    });

    it.each(variants)('edit (%s): allows later edits of the same marker', async variant => {
        createTable(variant);
        for (let attempt = 1; attempt <= 3; ++attempt) {
            startSession('edit', variant);
            const deferred = deferRequest('edit');
            confirmBy.click();
            expect(ServerCommands.edit).toHaveBeenCalledTimes(attempt);
            deferred.resolve(response('edit'));
            await flush();
            verifySuccess('edit', ...initialTimes.edit);
        }
    });

    it.each(cancelSessions)('%s (%s): ignores additional attempts after canceling a pending request with %s',
        async (operation, variant, cancel) => {
            createTable(variant);
            startSession(operation, variant);
            deferRequest(operation);
            confirmBy.click();
            fade = Promise.withResolvers();
            cancelBy[cancel]();
            await tryConfirmAll();
            expect(request[operation]).toHaveBeenCalledOnce();
        });

    const outcomes = {
        success : (deferred, data) => deferred.resolve(data),
        failure : deferred => deferred.reject(new Error('Request failed')),
    };

    const cancelOutcomes = cancelSessions.flatMap(session => Object.keys(outcomes).map(outcome => [...session, outcome]));

    it.each(cancelOutcomes)('%s (%s): a pending request canceled with %s does not affect a new session (%s)',
        async (operation, variant, cancel, outcome) => {
            createTable(variant);
            startSession(operation, variant);
            const canceled = deferRequest(operation);
            confirmBy.click();
            const canceledResponse = response(operation);
            cancelBy[cancel]();
            await flush();
            expect(inSession()).toBe(false);

            // The canceled request doesn't block the new one.
            startSession(operation, variant);
            deferRequest(operation);
            confirmBy.click();
            expect(request[operation]).toHaveBeenCalledTimes(2);

            // The canceled request completing doesn't allow for duplicates of the new one.
            fade = Promise.withResolvers();
            outcomes[outcome](canceled, canceledResponse);
            await flush();
            expect(inSession()).toBe(true);
            await tryConfirmAll();
            expect(request[operation]).toHaveBeenCalledTimes(2);
        });

    const markerRow = () => table.table().querySelector('.markerRow');

    /** Whether each of the first three columns of the marker row is top-aligned. */
    const alignment = () => [...markerRow().children].slice(0, 3).map(c => c.classList.contains('topAlignedPlainText'));

    /** The start and end times shown in a marker row that isn't being edited. */
    const displayedTimes = () => [1, 2].map(i => +markerRow().children[i].querySelector('span[title]').title);

    const cancelEditOutcomes = cancelOutcomes.filter(([operation]) => operation === 'edit').map(([, ...rest]) => rest);

    it.each(cancelEditOutcomes)('edit (%s): a pending request canceled with %s does not end a new session (%s)',
        async (variant, cancel, outcome) => {
            createTable(variant);
            const staticAlignment = alignment();
            startSession('edit', variant);
            const editAlignment = alignment();
            const canceled = deferRequest('edit');
            confirmBy.click();
            const canceledResponse = response('edit');
            cancelBy[cancel]();
            await flush();
            expect(inSession()).toBe(false);

            startSession('edit', variant);
            outcomes[outcome](canceled, canceledResponse);
            await flush();
            expect(inSession()).toBe(true);
            expect(alignment()).toEqual(editAlignment);
            expect(errorResponseOverlay).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);

            // The table reflects the result of the canceled request once the new session ends.
            cancelBy.click();
            await flush();
            expect(inSession()).toBe(false);
            expect(alignment()).toEqual(staticAlignment);
            expect(displayedTimes()).toEqual(outcome === 'success' ? initialTimes.edit : [60000, 120000]);
        });

    it.each(cancelEditOutcomes)('edit (%s): a pending request canceled with %s only resets the row once (%s)',
        async (variant, cancel, outcome) => {
            createTable(variant);
            const staticAlignment = alignment();
            startSession('edit', variant);
            const canceled = deferRequest('edit');
            confirmBy.click();
            const canceledResponse = response('edit');
            cancelBy[cancel]();
            await flush();
            expect(inSession()).toBe(false);

            outcomes[outcome](canceled, canceledResponse);
            await flush();
            expect(alignment()).toEqual(staticAlignment);
            expect(displayedTimes()).toEqual(outcome === 'success' ? initialTimes.edit : [60000, 120000]);
            expect(table.markers().map(m => [m.start, m.end])).toEqual([displayedTimes()]);

            // The row can still be edited normally.
            startSession('edit', variant);
            const deferred = deferRequest('edit');
            confirmBy.click();
            deferred.resolve(response('edit'));
            await flush();
            expect(alignment()).toEqual(staticAlignment);
            expect(displayedTimes()).toEqual(initialTimes.edit);
        });

    it.each(variants)('edit (%s): canceling repeatedly while fading out only resets the row once', async variant => {
        createTable(variant);
        const staticAlignment = alignment();
        startSession('edit', variant);
        const reset = vi.spyOn(ExistingMarkerRow.prototype, 'reset');
        fade = Promise.withResolvers();
        cancelBy.click();
        cancelBy.click();
        cancelBy.Escape();
        fade.resolve();
        await flush();
        expect(inSession()).toBe(false);
        expect(reset).toHaveBeenCalledOnce();
        expect(alignment()).toEqual(staticAlignment);
        reset.mockRestore();

        // The next session isn't affected either.
        startSession('edit', variant);
        cancelBy.click();
        await flush();
        expect(inSession()).toBe(false);
        expect(alignment()).toEqual(staticAlignment);
    });

    it('chapter dropdowns are labeled', () => {
        createTable('chapters');
        startSession('edit', 'chapters');
        const holders = document.querySelectorAll('.chapterSelect');
        expect(holders.length).toBe(2);
        for (const holder of holders) {
            const label = holder.querySelector('label');
            expect(label.htmlFor).toBeTruthy();
            expect(document.getElementById(label.htmlFor)).toBe(holder.querySelector('select'));
        }
    });

    /** The thumbnails that were hidden since the last time slideUp was cleared. */
    const hiddenThumbnails = () => slideUp.mock.calls.map(([ele]) => ele);

    it('edit (thumbnails): starting an edit again while editing keeps thumbnails working', async () => {
        createTable('thumbnails');
        navTarget('thumb-collapse').click(); // Show static thumbnails, which need to be hidden before editing.
        await flush();

        // Both clicks wait for the static thumbnails to be hidden before starting the edit session.
        fade = Promise.withResolvers();
        navTarget('edit').click();
        navTarget('edit').click();
        fade.resolve();
        await flush();
        expect(inSession()).toBe(true);

        slideUp.mockClear();
        timeInput(false /*end*/).dispatchEvent(new KeyboardEvent('keydown', { key : 't', bubbles : true, cancelable : true }));
        await flush();
        expect(hiddenThumbnails()).toEqual([...markerRow().querySelectorAll('.inputThumb')]);
        expect(hiddenThumbnails().length).toBe(2);
    });

    /** Press 't' in the start time input of the current session. */
    const pressT = (modifiers={}) => {
        const event = new KeyboardEvent('keydown', { key : 't', bubbles : true, cancelable : true, ...modifiers });
        timeInput(false /*end*/).dispatchEvent(event);
        return event;
    };

    it('edit (thumbnails): "t" can be typed in a text reference', async () => {
        createTable('thumbnails');
        startSession('edit', 'thumbnails');
        const input = timeInput(false /*end*/);
        input.value = '=Ch(In';
        input.setSelectionRange(input.value.length, input.value.length);
        slideUp.mockClear();
        expect(pressT().defaultPrevented).toBe(false);
        await flush();
        expect(hiddenThumbnails()).toEqual([]);
    });

    it.each(['metaKey', 'ctrlKey', 'altKey', 'shiftKey'])('edit (thumbnails): ignores "t" when %s is pressed', async modifier => {
        createTable('thumbnails');
        startSession('edit', 'thumbnails');
        slideUp.mockClear();
        pressT({ [modifier] : true });
        await flush();
        expect(hiddenThumbnails()).toEqual([]);

        // But still works without modifiers.
        pressT();
        await flush();
        expect(hiddenThumbnails().length).toBe(2);
    });

    /** A credits marker that's added to the table for overlap tests. */
    const credits = {
        id : markerId + 1, start : 200000, end : 250000, markerType : MarkerType.Credits, createDate : 0, modifiedDate : null };

    /** The times entered for each operation. An add overlaps both markers, an edit of the intro overlaps the credits. */
    const overlapTimes = { add : [100000, 210000], edit : [60000, 210000] };

    /** The [type, start, end] of the markers the dialog should list for each operation. */
    const listed = {
        add : [['Intro', msToHms(60000), msToHms(120000)], ['Credits', msToHms(200000), msToHms(250000)]],
        edit : [['Credits', msToHms(200000), msToHms(250000)]],
    };

    const overlay = () => document.querySelector('#mainOverlay');
    const dialogButton = text => [...overlay().querySelectorAll('.button')].find(button => button.textContent === text);
    const listedMarkers = () => [...overlay().querySelectorAll('tbody tr')].map(row => [...row.children].map(td => td.textContent));
    const tableMarkers = () => table.markers().map(m => [m.id, m.start, m.end]);

    /** Fill in the fields of a server marker response that the tests don't care about. */
    const asMarker = marker => ({ markerType : MarkerType.Intro, createDate : 0, modifiedDate : null, ...marker });

    /** Start an add/edit session for markers that overlap existing ones. */
    const overlapSession = operation => {
        createTable('standard', [{ ...credits }]);
        startSession(operation, 'standard');
        enterTimes(...overlapTimes[operation]);
    };

    /** Where focus should go back to after the dialog is dismissed, based on how the add/edit was confirmed. */
    const focusBack = { click : () => navTarget('edit-confirm'), 'Ctrl+Enter' : () => timeInput(false /*end*/) };

    /** All the different ways to go back to editing. */
    const goBackBy = {
        Escape : () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key : 'Escape', bubbles : true })),
        'Go Back' : () => dialogButton('Go Back').click(),
    };

    const goBackSessions = [];
    for (const operation of ['add', 'edit']) {
        for (const confirm of Object.keys(focusBack)) {
            for (const goBack of Object.keys(goBackBy)) {
                goBackSessions.push([operation, confirm, goBack]);
            }
        }
    }

    it.each(goBackSessions)('%s: overlap confirmed with %s shows a dialog, and %s returns to the edit',
        async (operation, confirm, goBack) => {
            overlapSession(operation);
            confirmBy[confirm]();
            await flush();
            expect(overlay()).not.toBeNull();
            expect(listedMarkers()).toEqual(listed[operation]);
            expect(overlay().contains(document.activeElement)).toBe(true);
            expect(errorToast).not.toHaveBeenCalled();

            goBackBy[goBack]();
            await flush();
            expect(overlay()).toBeNull();
            expect(inSession()).toBe(true);
            expect([timeInput(false /*end*/).value, timeInput(true /*end*/).value]).toEqual(overlapTimes[operation].map(String));
            expect(document.activeElement).toBe(focusBack[confirm]());
            expect(request[operation]).not.toHaveBeenCalled();

            // The user can try again.
            confirmBy[confirm]();
            await flush();
            expect(listedMarkers()).toEqual(listed[operation]);
            dialogButton('Go Back').click();
            await flush();
            expect(inSession()).toBe(true);
            expect(request[operation]).not.toHaveBeenCalled();
        });

    /** What the server returns for each operation/resolve type, and what the table should look like afterwards. */
    const resolved = {
        add : {
            [BulkMarkerResolveType.Merge] : {
                response : { marker : { id : markerId, start : 60000, end : 250000 }, isAdd : false, deletedMarkers : [credits] },
                expected : [[markerId, 60000, 250000]],
            },
            [BulkMarkerResolveType.Overwrite] : {
                response : {
                    marker : { id : markerId + 2, start : 100000, end : 210000 },
                    isAdd : true,
                    deletedMarkers : [{ id : markerId, start : 60000, end : 120000, markerType : MarkerType.Intro }, credits],
                },
                expected : [[markerId + 2, 100000, 210000]],
            },
        },
        edit : {
            [BulkMarkerResolveType.Merge] : {
                response : { marker : { id : markerId, start : 60000, end : 250000 }, isAdd : false, deletedMarkers : [credits] },
                expected : [[markerId, 60000, 250000]],
            },
            [BulkMarkerResolveType.Overwrite] : {
                response : { marker : { id : markerId, start : 60000, end : 210000 }, isAdd : false, deletedMarkers : [credits] },
                expected : [[markerId, 60000, 210000]],
            },
        },
    };

    const resolveSessions = ['add', 'edit'].flatMap(operation => ['Merge', 'Overwrite'].map(resolveType => [operation, resolveType]));

    it.each(resolveSessions)('%s: %s sends a single request and updates the table', async (operation, resolveTypeName) => {
        const resolveType = BulkMarkerResolveType[resolveTypeName];
        overlapSession(operation);
        confirmBy.click();
        confirmBy.click(); // Doesn't show a second dialog
        await flush();
        expect(overlay().querySelectorAll('.markerOverlapTable').length).toBe(1);

        const deferred = deferRequest(operation);
        dialogButton(resolveTypeName).click();
        await flush();
        expect(overlay()).toBeNull();
        expect(request[operation]).toHaveBeenCalledOnce();
        expect(request[operation === 'add' ? 'edit' : 'add']).not.toHaveBeenCalled();
        expect(request[operation].mock.lastCall).toEqual(
            [MarkerType.Intro, operation === 'add' ? 1 : markerId, ...overlapTimes[operation], 0, resolveType]);

        const { response : serverResponse, expected } = resolved[operation][resolveType];
        parentRow.updateMarkerBreakdown.mockClear();
        deferred.resolve({
            ...serverResponse,
            marker : asMarker(serverResponse.marker),
            deletedMarkers : serverResponse.deletedMarkers.map(asMarker),
        });
        await flush();
        expect(request[operation]).toHaveBeenCalledOnce();
        expect(errorResponseOverlay).not.toHaveBeenCalled();
        expect(inSession()).toBe(false);
        expect(tableMarkers()).toEqual(expected);
        expect(document.querySelectorAll(`[${Attributes.TableNav}="edit"]`).length).toBe(expected.length);
        expect(navTarget('edit-confirm')).toBeNull();
        expect(parentRow.updateMarkerBreakdown).toHaveBeenCalled();
    });

    it.each(['add', 'edit'])('%s: does not send a resolve type without overlap', async operation => {
        createTable('standard', [{ ...credits }]);
        startSession(operation, 'standard');
        const deferred = deferRequest(operation);
        confirmBy.click();
        expect(request[operation].mock.lastCall[5]).toBeUndefined();
        deferred.resolve(response(operation));
        await flush();
        expect(overlay()).toBeNull();
        expect(inSession()).toBe(false);
    });
});
