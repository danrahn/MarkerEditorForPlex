import { beforeEach, describe, expect, it, vi } from 'vitest';

import { $span } from '../../Client/Script/HtmlHelpers.js';

/**
 * Tests for the DetachedModeManager. The manager has many UI/DOM dependencies, so the bulk of
 * these tests focus on the basic lifecycle of the singleton and interaction with the server-side commands.
 */

let DetachedModeManager;
let DetachedMode;

/** Mocks for ServerCommands - each test customizes the return value as needed. */
const detachedStatus = vi.fn();
const detachedCommitPreview = vi.fn();
const detachedUndoChange = vi.fn();
const detachedCommit = vi.fn();
const detachedDiscard = vi.fn();
const detachedStart = vi.fn();
let overlayBuild;
let overlayReplace;

async function loadModule() {
    vi.resetModules();
    detachedStatus.mockReset();
    detachedCommitPreview.mockReset();
    detachedUndoChange.mockReset();
    detachedCommit.mockReset();
    detachedDiscard.mockReset();
    detachedStart.mockReset();
    overlayBuild = vi.fn().mockResolvedValue(undefined);
    overlayReplace = vi.fn();
    detachedStatus.mockResolvedValue({ active : false, mode : 'live', forkDatabasePath : null });

    // Provide a minimal #status host element so #buildIndicator doesn't bail out.
    document.body.innerHTML = '<div id="status"></div>';

    vi.doMock('../../Client/Script/Commands.js', () => ({
        ServerCommands : {
            detachedStatus,
            detachedCommitPreview,
            detachedStart,
            detachedDiscard,
            detachedCommit,
            detachedUndoChange,
        },
    }));

    vi.doMock('../../Client/Script/ButtonCreator.js', () => ({
        default : {
            fullButton : (text, _icon, _color, onClick, options={}) => {
                const btn = document.createElement('button');
                btn.textContent = text;
                if (options.id) btn.id = options.id;
                if (options.class) btn.className = options.class;
                btn.addEventListener('click', e => onClick(e, btn));
                return btn;
            },
            dynamicButton : (text, _icon, _color, onClick, options={}) => {
                const btn = document.createElement('button');
                btn.textContent = text;
                if (options.class) btn.className = options.class;
                btn.addEventListener('click', e => onClick(e, btn));
                return btn;
            },
            setText : (btn, text) => { btn.textContent = text; },
            setIcon : () => {},
            textButton : (text) => {
                const btn = document.createElement('button');
                btn.textContent = text;
                return btn;
            },
        },
    }));

    vi.doMock('../../Client/Script/Overlay.js', () => ({
        default : {
            build : (...args) => overlayBuild(...args),
            replace : (...args) => overlayReplace(...args),
            dismiss : vi.fn(),
            show : vi.fn().mockResolvedValue(undefined),
        },
    }));

    vi.doMock('../../Client/Script/ErrorHandling.js', () => ({
        errorResponseOverlay : vi.fn(),
        errorToast : vi.fn(),
    }));

    vi.doMock('../../Client/Script/Tooltip.js', () => ({
        default : { setTooltip : vi.fn(), setText : vi.fn() },
        TooltipTextSize : { Smaller : 0, Regular : 1, Larger : 2 },
    }));

    vi.doMock('../../Client/Script/AnimationHelpers.js', () => ({
        flashBackground : vi.fn(),
    }));

    vi.doMock('../../Client/Script/SVGHelper.js', () => ({
        getSvgIcon : () => document.createElement('span'),
    }));

    vi.doMock('MarkerTable', () => ({
        TableElements : {
            timeData : (time) => {
                const span = document.createElement('span');
                span.textContent = String(time);
                return span;
            },
        },
    }));

    ({ DetachedModeManager, DetachedMode } = await import('../../Client/Script/DetachedModeManager.js'));
}

describe('DetachedModeManager (singleton lifecycle)', () => {
    beforeEach(async () => {
        await loadModule();
    });

    it('DetachedMode binding is undefined before CreateInstance', () => {
        expect(DetachedMode).toBeUndefined();
    });

    it('CreateInstance builds the indicator and refreshes status', async () => {
        DetachedModeManager.CreateInstance();
        // Allow the async refreshStatus call kicked off by initialize() to settle.
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const indicator = document.getElementById('detachedModeIndicator');
        expect(indicator).not.toBeNull();
        expect(detachedStatus).toHaveBeenCalled();
    });

    it('isActive() reflects the latest status fetched from the server', async () => {
        detachedStatus.mockResolvedValue({ active : true, mode : 'detached', forkDatabasePath : '/tmp/fork.db' });
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        // The live binding picks up the instance after CreateInstance.
        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        expect(liveBinding.isActive()).toBe(true);
    });

    it('isActive() is falsy when status reports inactive', async () => {
        detachedStatus.mockResolvedValue({ active : false, mode : 'live', forkDatabasePath : null });
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        expect(liveBinding.isActive()).toBeFalsy();
    });

    it('indicator hidden when detached mode is inactive', async () => {
        detachedStatus.mockResolvedValue({ active : false, mode : 'live', forkDatabasePath : null });
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const indicator = document.getElementById('detachedModeIndicator');
        expect(indicator.classList.contains('hidden')).toBe(true);
    });

    it('indicator visible when detached mode is active', async () => {
        detachedStatus.mockResolvedValue({ active : true, mode : 'detached', forkDatabasePath : '/tmp/fork.db' });
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const indicator = document.getElementById('detachedModeIndicator');
        expect(indicator.classList.contains('hidden')).toBe(false);
        expect(indicator.classList.contains('detachedModeActive')).toBe(true);
    });

    it('refreshStatus failure marks indicator as error', async () => {
        detachedStatus.mockRejectedValue(new Error('Server unreachable'));
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const indicator = document.getElementById('detachedModeIndicator');
        expect(indicator.classList.contains('detachedModeError')).toBe(true);
        expect(indicator.classList.contains('hidden')).toBe(true);
    });

    it('CreateInstance called twice does not create a second instance', async () => {
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        const callCountAfterFirst = detachedStatus.mock.calls.length;

        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        // Should warn and skip - no additional refresh call.
        expect(detachedStatus.mock.calls.length).toBe(callCountAfterFirst);
    });

    it('showOverlay fetches non-invasive preview when detached is active', async () => {
        detachedStatus.mockResolvedValue({ active : true, mode : 'detached', forkDatabasePath : '/tmp/fork.db' });
        detachedCommitPreview.mockResolvedValue({
            checkpointActionId : 0,
            touchedParentIds : [],
            pendingChanges : [],
            commit : { parentCount : 0, deletedMarkers : 0, insertedMarkers : 0, potentialRemappedMarkerIds : 0 },
            detached : { active : true, mode : 'detached' },
        });

        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay();

        // Non-invasive preview should have been requested (includeLiveImpact=false).
        const previewCalls = detachedCommitPreview.mock.calls;
        expect(previewCalls.length).toBeGreaterThan(0);
        expect(previewCalls[0][0]).toBe(false);
    });

    it('only sends one start request when Enter Detached Mode is clicked twice', async () => {
        let resolveStart;
        detachedStart.mockReturnValue(new Promise(resolve => { resolveStart = resolve; }));

        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay();

        const content = overlayBuild.mock.calls.at(-1)[1];
        const enter = content.querySelector('#enterDetachedButton');
        enter.click();
        expect(enter.classList.contains('disabled')).toBe(true);
        expect(content.querySelector('#refreshDetachedButton').classList.contains('disabled')).toBe(true);
        enter.click();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(detachedStart).toHaveBeenCalledTimes(1);
        resolveStart({ active : true });
    });

    it('showOverlay does not fetch preview when detached is inactive', async () => {
        detachedStatus.mockResolvedValue({ active : false, mode : 'live', forkDatabasePath : null });

        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay();

        expect(detachedCommitPreview).not.toHaveBeenCalled();
    });
});

/**
 * Build a preview result with the given pending rows and conflicts.
 * @param {object[]} rows
 * @param {object[]} [conflicts=[]] */
function previewWith(rows, conflicts=[]) {
    return {
        checkpointActionId : 0,
        touchedParentIds : [...new Set(rows.map(row => row.parentId))],
        pendingChanges : rows.length === 0 ? [] : [{
            sectionId : 1, sectionName : 'TV', sectionType : 2,
            media : [{ mediaId : 1, mediaTitle : 'Show', mediaYear : null, rows : rows }],
        }],
        commit : {
            parentCount : rows.length, deletedMarkers : 0, insertedMarkers : rows.length, updatedMarkers : 0,
            potentialRemappedMarkerIds : 0, conflicts : conflicts,
        },
        detached : { active : true, mode : 'detached' },
    };
}

const pendingAdd = {
    markerId : 50, operation : 'add', markerType : 'intro', start : 1000, end : 5000, final : false,
    oldMarkerType : null, oldStart : null, oldEnd : null, createdAt : 1700000000, sectionId : 1, sectionName : 'TV',
    sectionType : 2, mediaId : 1, mediaTitle : 'Show', mediaYear : null, parentId : 3, episodeIndex : 1, seasonIndex : 1,
    episodeTitle : 'Pilot',
};

describe('DetachedModeManager (overlay)', () => {
    beforeEach(async () => {
        await loadModule();
        detachedStatus.mockResolvedValue({ active : true, mode : 'detached', forkDatabasePath : '/tmp/fork.db', startedAt : 1700000000 });
    });

    async function openOverlay(includePreview) {
        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay(undefined, includePreview);
        /** @type {HTMLElement} */
        const content = overlayBuild.mock.calls.at(-1)[1];
        return content;
    }

    it('shows conflicts and a resolution choice when the live preview reports them', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [{
            parentId : 3, mediaTitle : 'Show', episodeTitle : 'Pilot', seasonIndex : 1, episodeIndex : 1, sectionName : 'TV' }]));

        const content = await openOverlay(true /*includePreview*/);
        expect(content.textContent).toContain('Changed Outside of Detached Mode');
        expect(content.textContent).toContain('TV: Show - S01E01 (Pilot)');
        const select = content.querySelector('#detachedConflictResolution');
        expect(select).not.toBeNull();
        expect(select.value).toBe('merge');
    });

    it('does not show a conflicts section without conflicts', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        const content = await openOverlay(true /*includePreview*/);
        expect(content.textContent).not.toContain('Changed Outside of Detached Mode');
    });

    it('undo does not query the live database unless a preview was requested', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        detachedUndoChange.mockResolvedValue({ markerId : 50, operation : 'add', parentIds : [3] });

        const content = await openOverlay(false /*includePreview*/);
        detachedCommitPreview.mockClear();
        detachedCommitPreview.mockResolvedValue(previewWith([]));

        content.querySelector('.detachedPendingUndoButton').click();
        await vi.waitFor(() => expect(overlayReplace).toHaveBeenCalled());

        expect(detachedUndoChange).toHaveBeenCalledWith(50);
        expect(detachedCommitPreview).toHaveBeenCalled();
        for (const call of detachedCommitPreview.mock.calls) {
            expect(call[0]).toBe(false);
        }
    });

    it('requires a second click to discard pending changes', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        detachedDiscard.mockResolvedValue({ success : true });

        const content = await openOverlay(false /*includePreview*/);
        const discard = content.querySelector('#discardDetachedButton');
        discard.click();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(detachedDiscard).not.toHaveBeenCalled();
        expect(discard.textContent).toBe('Confirm Discard');

        discard.click();
        await vi.waitFor(() => expect(detachedDiscard).toHaveBeenCalledTimes(1));
    });

    it('discards immediately when there are no pending changes', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([]));
        detachedDiscard.mockResolvedValue({ success : true });

        const content = await openOverlay(false /*includePreview*/);
        content.querySelector('#discardDetachedButton').click();
        await vi.waitFor(() => expect(detachedDiscard).toHaveBeenCalledTimes(1));
    });

    it('offers a page reload after undoing a change', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        detachedUndoChange.mockResolvedValue({ markerId : 50, operation : 'add', parentIds : [3] });

        const content = await openOverlay(false /*includePreview*/);
        expect(content.querySelector('#reloadDetachedButton')).toBeNull();

        detachedCommitPreview.mockResolvedValue(previewWith([]));
        content.querySelector('.detachedPendingUndoButton').click();
        await vi.waitFor(() => expect(overlayReplace).toHaveBeenCalled());

        /** @type {HTMLElement} */
        const updated = overlayReplace.mock.calls.at(-1)[0];
        expect(updated.querySelector('#reloadDetachedButton')).not.toBeNull();
        expect(updated.textContent).toContain('Some changes were undone');
    });

    it('does not report a successful undo as failed if refreshing the status fails', async () => {
        const { errorResponseOverlay } = await import('../../Client/Script/ErrorHandling.js');
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        detachedUndoChange.mockResolvedValue({ markerId : 50, operation : 'add', parentIds : [3] });

        const content = await openOverlay(false /*includePreview*/);
        detachedStatus.mockRejectedValue(new Error('Server unreachable'));
        content.querySelector('.detachedPendingUndoButton').click();
        await vi.waitFor(() => expect(errorResponseOverlay).toHaveBeenCalled());

        expect(detachedUndoChange).toHaveBeenCalledExactlyOnceWith(50);
        expect(overlayReplace).not.toHaveBeenCalled();
        const [message, , onDismiss] = errorResponseOverlay.mock.calls.at(-1);
        expect(message).not.toContain('Failed to undo');
        expect(message).toContain('was undone');

        // Dismissing the error should show up-to-date data once the server is back.
        detachedStatus.mockResolvedValue({ active : true, mode : 'detached', forkDatabasePath : '/tmp/fork.db', startedAt : 1700000000 });
        detachedCommitPreview.mockResolvedValue(previewWith([]));
        await onDismiss();
        /** @type {HTMLElement} */
        const reopened = overlayBuild.mock.calls.at(-1)[1];
        expect(reopened.querySelector('.detachedPendingUndoButton')).toBeNull();
        expect(reopened.textContent).toContain('Some changes were undone');
        expect(detachedUndoChange).toHaveBeenCalledTimes(1);
    });

    /**
     * Make previews that query the live database fail, while still returning the given detached-only preview.
     * @param {object} nonInvasivePreview */
    function failLivePreview(nonInvasivePreview) {
        detachedCommitPreview.mockImplementation(includeLiveImpact => (includeLiveImpact ?
            Promise.reject(new Error('Live database is busy')) :
            Promise.resolve(nonInvasivePreview)));
    }

    it('does not list undone changes if the live preview fails after an undo', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        detachedUndoChange.mockResolvedValue({ markerId : 50, operation : 'add', parentIds : [3] });

        const content = await openOverlay(true /*includePreview*/);
        failLivePreview(previewWith([]));

        content.querySelector('.detachedPendingUndoButton').click();
        await vi.waitFor(() => expect(overlayReplace).toHaveBeenCalled());

        /** @type {HTMLElement} */
        const updated = overlayReplace.mock.calls.at(-1)[0];
        expect(updated.querySelector('.detachedPendingUndoButton')).toBeNull();
        expect(updated.textContent).toContain('No pending marker edits to review.');
    });

    it('asks to confirm a discard if the live preview fails and an older preview had no changes', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([]));
        detachedDiscard.mockResolvedValue({ success : true });
        const content = await openOverlay(true /*includePreview*/);

        // Changes were made since the last preview, but refreshing it can't reach the live database.
        failLivePreview(previewWith([pendingAdd]));

        content.querySelector('#previewDetachedButton').click();
        await vi.waitFor(() => expect(overlayBuild).toHaveBeenCalledTimes(2));

        /** @type {HTMLElement} */
        const refreshed = overlayBuild.mock.calls.at(-1)[1];
        expect(refreshed.querySelector('.detachedPendingUndoButton')).not.toBeNull();
        refreshed.querySelector('#discardDetachedButton').click();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(detachedDiscard).not.toHaveBeenCalled();
    });

    /**
     * Returns a promise that stays pending until the returned resolve/reject functions are called.
     * @returns {{ promise: Promise<any>, resolve: (value?: any) => void, reject: (err: any) => void }} */
    function deferred() {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    }

    it('ignores other actions while a commit is in flight', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        const commit = deferred();
        detachedCommit.mockReturnValue(commit.promise);
        detachedDiscard.mockResolvedValue({ success : true });
        detachedUndoChange.mockResolvedValue({ markerId : 50, operation : 'add', parentIds : [3] });

        const content = await openOverlay(false /*includePreview*/);
        const commitButton = content.querySelector('#commitDetachedButton');
        commitButton.click();
        expect(detachedCommit).toHaveBeenCalledTimes(1);

        // Everything but Back should look (and act) disabled while the commit runs.
        expect(commitButton.classList.contains('disabled')).toBe(true);
        expect(content.querySelector('#discardDetachedButton').classList.contains('disabled')).toBe(true);
        expect(content.querySelector('#previewDetachedButton').classList.contains('disabled')).toBe(true);
        expect(content.querySelector('.detachedPendingUndoButton').classList.contains('disabled')).toBe(true);
        expect(content.querySelector('#backDetachedButton').classList.contains('disabled')).toBe(false);

        // Even if clicks get through (e.g. a double-click), they must not send overlapping requests.
        commitButton.click();
        const discard = content.querySelector('#discardDetachedButton');
        discard.click();
        discard.click();
        content.querySelector('.detachedPendingUndoButton').click();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        expect(detachedCommit).toHaveBeenCalledTimes(1);
        expect(detachedDiscard).not.toHaveBeenCalled();
        expect(detachedUndoChange).not.toHaveBeenCalled();
        expect(discard.textContent).toBe('Discard');

        // Once the commit completes, its success is the only outcome.
        commit.resolve({ success : true });
        const { flashBackground } = await import('../../Client/Script/AnimationHelpers.js');
        await vi.waitFor(() => expect(flashBackground).toHaveBeenCalledTimes(1));
        const { errorResponseOverlay } = await import('../../Client/Script/ErrorHandling.js');
        expect(errorResponseOverlay).not.toHaveBeenCalled();
    });

    it('ignores a commit while a discard is in flight', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([]));
        const discard = deferred();
        detachedDiscard.mockReturnValue(discard.promise);

        const content = await openOverlay(false /*includePreview*/);
        content.querySelector('#discardDetachedButton').click();
        expect(detachedDiscard).toHaveBeenCalledTimes(1);

        content.querySelector('#commitDetachedButton').click();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(detachedCommit).not.toHaveBeenCalled();
        discard.resolve({ success : true });
    });

    it('ignores a commit while an undo is in flight', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        const undo = deferred();
        detachedUndoChange.mockReturnValue(undo.promise);

        const content = await openOverlay(false /*includePreview*/);
        content.querySelector('.detachedPendingUndoButton').click();
        expect(detachedUndoChange).toHaveBeenCalledTimes(1);
        expect(content.querySelector('#commitDetachedButton').classList.contains('disabled')).toBe(true);

        content.querySelector('#commitDetachedButton').click();
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(detachedCommit).not.toHaveBeenCalled();

        undo.resolve({ markerId : 50, operation : 'add', parentIds : [3] });
        await vi.waitFor(() => expect(overlayReplace).toHaveBeenCalled());
    });

    it('allows another commit after a failed one', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        detachedCommit.mockRejectedValueOnce(new Error('Plex database is busy'));

        const content = await openOverlay(false /*includePreview*/);
        content.querySelector('#commitDetachedButton').click();
        const { flashBackground } = await import('../../Client/Script/AnimationHelpers.js');
        await vi.waitFor(() => expect(flashBackground).toHaveBeenCalledTimes(1));

        // Dismissing the error reopens the overlay, with usable buttons.
        detachedCommit.mockResolvedValue({ success : true });
        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay();
        const reopened = overlayBuild.mock.calls.at(-1)[1];
        expect(reopened.querySelector('#commitDetachedButton').classList.contains('disabled')).toBe(false);
        reopened.querySelector('#commitDetachedButton').click();
        expect(detachedCommit).toHaveBeenCalledTimes(2);
    });

    const conflict = {
        parentId : 3, mediaTitle : 'Show', episodeTitle : 'Pilot', seasonIndex : 1, episodeIndex : 1, sectionName : 'TV',
    };

    /**
     * Select the 'overwrite' conflict resolution, and return the overlay content after the resulting refresh.
     * @param {HTMLElement} content
     * @returns {Promise<HTMLElement>} */
    async function chooseOverwrite(content) {
        const select = content.querySelector('#detachedConflictResolution');
        select.value = 'overwrite';
        select.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(overlayReplace).toHaveBeenCalled());
        return overlayReplace.mock.calls.at(-1)[0];
    }

    it('commits with the conflict resolution that is displayed', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [conflict]));
        const content = await openOverlay(true /*includePreview*/);
        const updated = await chooseOverwrite(content);

        // The refreshed overlay (and its impact numbers) should reflect the choice.
        expect(detachedCommitPreview).toHaveBeenLastCalledWith(true, 'overwrite');
        expect(updated.querySelector('#detachedConflictResolution').value).toBe('overwrite');

        updated.querySelector('#commitDetachedButton').click();
        expect(detachedCommit).toHaveBeenCalledExactlyOnceWith('overwrite');
    });

    it('does not keep the conflict resolution after reopening the overlay without a preview', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [conflict]));
        await chooseOverwrite(await openOverlay(true /*includePreview*/));

        // Status-only, like clicking on the indicator.
        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay();
        /** @type {HTMLElement} */
        const reopened = overlayBuild.mock.calls.at(-1)[1];
        expect(reopened.querySelector('#detachedConflictResolution')).toBeNull();

        reopened.querySelector('#commitDetachedButton').click();
        expect(detachedCommit).toHaveBeenCalledExactlyOnceWith('merge');

        // Asking for a preview again should also start over.
        await liveBinding.showOverlay(undefined, true /*includePreview*/);
        expect(detachedCommitPreview).toHaveBeenLastCalledWith(true, 'merge');
        expect(overlayBuild.mock.calls.at(-1)[1].querySelector('#detachedConflictResolution').value).toBe('merge');
    });

    it('does not keep the conflict resolution if refreshing the preview fails', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [conflict]));
        const content = await openOverlay(true /*includePreview*/);

        detachedCommitPreview.mockRejectedValue(new Error('Live database is busy'));
        const updated = await chooseOverwrite(content);
        expect(updated.querySelector('#detachedConflictResolution')).toBeNull();

        updated.querySelector('#commitDetachedButton').click();
        expect(detachedCommit).toHaveBeenCalledExactlyOnceWith('merge');
    });

    it('shows an error if refreshing the status fails after changing the conflict resolution', async () => {
        const { errorResponseOverlay } = await import('../../Client/Script/ErrorHandling.js');
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [conflict]));
        const content = await openOverlay(true /*includePreview*/);

        detachedStatus.mockRejectedValue(new Error('Server unreachable'));
        const select = content.querySelector('#detachedConflictResolution');
        select.value = 'overwrite';
        select.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(errorResponseOverlay).toHaveBeenCalled());
        expect(overlayReplace).not.toHaveBeenCalled();

        // Coming back shouldn't commit with a choice whose impact was never shown.
        detachedStatus.mockResolvedValue({ active : true, mode : 'detached', forkDatabasePath : '/tmp/fork.db', startedAt : 1700000000 });
        await errorResponseOverlay.mock.calls.at(-1)[2]();
        overlayBuild.mock.calls.at(-1)[1].querySelector('#commitDetachedButton').click();
        expect(detachedCommit).toHaveBeenCalledExactlyOnceWith('merge');
    });

    it('does not keep the conflict resolution if the refreshed preview has no conflicts', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [conflict]));
        const content = await openOverlay(true /*includePreview*/);

        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd]));
        const updated = await chooseOverwrite(content);
        expect(updated.querySelector('#detachedConflictResolution')).toBeNull();

        updated.querySelector('#commitDetachedButton').click();
        expect(detachedCommit).toHaveBeenCalledExactlyOnceWith('merge');
    });

    /**
     * Return text that should be displayed verbatim, but is parsed as an element (and entities) if it's treated as HTML.
     * @param {string} name */
    const markup = name => `<img class="injected" src="x"> &lt;${name}&gt;`;

    /**
     * Verify that the given element displays the exact text given, without any of it being parsed as HTML.
     * @param {HTMLElement} element
     * @param {string} text */
    function expectPlainText(element, text) {
        expect(element.querySelector('.injected')).toBeNull();
        expect(element.textContent).toBe(text);
    }

    /**
     * Retrieve the tooltip of the given element, as it's built when it's shown.
     * @param {HTMLElement} target
     * @returns {Promise<HTMLElement>} */
    async function tooltipFor(target) {
        const { default : Tooltip } = await import('../../Client/Script/Tooltip.js');
        const tooltip = Tooltip.setTooltip.mock.calls.find(call => call[0] === target)[1];
        return typeof tooltip === 'string' ? $span(tooltip) : tooltip; // See Tooltip.showTooltip
    }

    it('displays library and media titles as plain text', async () => {
        const preview = previewWith([pendingAdd]);
        preview.pendingChanges[0].sectionName = markup('TV');
        preview.pendingChanges[0].media[0].mediaTitle = markup('Show');
        detachedCommitPreview.mockResolvedValue(preview);

        const content = await openOverlay(false /*includePreview*/);
        expectPlainText(content.querySelector('.detachedPendingSection h3'), markup('TV'));
        expectPlainText(content.querySelector('.detachedPendingMediaTitle'), markup('Show'));
    });

    it('displays movie titles with a year as plain text', async () => {
        const preview = previewWith([{ ...pendingAdd, sectionType : 1 }]);
        preview.pendingChanges[0].sectionType = 1;
        Object.assign(preview.pendingChanges[0].media[0], { mediaTitle : markup('Movie'), mediaYear : 2000 });
        detachedCommitPreview.mockResolvedValue(preview);

        const content = await openOverlay(false /*includePreview*/);
        expectPlainText(content.querySelector('.detachedPendingMediaTitle'), `${markup('Movie')} (2000)`);
    });

    it('displays conflicting items as plain text', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([pendingAdd], [{
            ...conflict, sectionName : markup('TV'), mediaTitle : markup('Show'), episodeTitle : markup('Pilot') }]));

        const content = await openOverlay(true /*includePreview*/);
        expectPlainText(
            content.querySelector('.detachedConflictList li'),
            `${markup('TV')}: ${markup('Show')} - S01E01 (${markup('Pilot')})`);
    });

    it('displays episode titles as plain text', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([{ ...pendingAdd, episodeTitle : markup('Pilot') }]));

        const content = await openOverlay(false /*includePreview*/);
        expectPlainText(await tooltipFor(content.querySelector('.detachedPendingEpisodeCode')), markup('Pilot'));
    });

    it('displays unknown operations and marker types as plain text', async () => {
        detachedCommitPreview.mockResolvedValue(previewWith([
            {
                ...pendingAdd, operation : 'edit', markerType : markup('new'),
                oldMarkerType : markup('old'), oldStart : 2000, oldEnd : 5000,
            },
            { ...pendingAdd, operation : markup('operation') },
        ]));

        const content = await openOverlay(false /*includePreview*/);
        const [edited, unknown] = content.querySelectorAll('.detachedPendingTable tbody tr');
        expectPlainText(edited.children[1], markup('new'));
        expectPlainText(
            await tooltipFor(edited.children[0].firstElementChild),
            `Previously: ${markup('old')}, 00:02.000 - 00:05.000`);
        expectPlainText(unknown.children[0], markup('operation'));
    });
});

