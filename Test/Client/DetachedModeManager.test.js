import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tests for the DetachedModeManager. The manager has many UI/DOM dependencies, so the bulk of
 * these tests focus on the basic lifecycle of the singleton and interaction with the server-side commands.
 */

let DetachedModeManager;
let DetachedMode;

/** Mocks for ServerCommands - each test customizes the return value as needed. */
const detachedStatus = vi.fn();
const detachedCommitPreview = vi.fn();

async function loadModule() {
    vi.resetModules();
    detachedStatus.mockReset();
    detachedCommitPreview.mockReset();
    detachedStatus.mockResolvedValue({ active : false, mode : 'live', forkDatabasePath : null });

    // Provide a minimal #status host element so #buildIndicator doesn't bail out.
    document.body.innerHTML = '<div id="status"></div>';

    vi.doMock('../../Client/Script/Commands.js', () => ({
        ServerCommands : {
            detachedStatus : detachedStatus,
            detachedCommitPreview : detachedCommitPreview,
            detachedStart : vi.fn(),
            detachedDiscard : vi.fn(),
            detachedCommit : vi.fn(),
            detachedUndoChange : vi.fn(),
        },
    }));

    vi.doMock('../../Client/Script/ButtonCreator.js', () => ({
        default : {
            fullButton : (text, _icon, _color, _onClick, options={}) => {
                const btn = document.createElement('button');
                btn.textContent = text;
                if (options.id) btn.id = options.id;
                if (options.class) btn.className = options.class;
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
            build : vi.fn().mockResolvedValue(undefined),
            dismiss : vi.fn(),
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

    it('showOverlay does not fetch preview when detached is inactive', async () => {
        detachedStatus.mockResolvedValue({ active : false, mode : 'live', forkDatabasePath : null });

        DetachedModeManager.CreateInstance();
        await new Promise(resolve => { setTimeout(resolve, 0); });

        const { DetachedMode : liveBinding } = await import('../../Client/Script/DetachedModeManager.js');
        await liveBinding.showOverlay();

        expect(detachedCommitPreview).not.toHaveBeenCalled();
    });
});
