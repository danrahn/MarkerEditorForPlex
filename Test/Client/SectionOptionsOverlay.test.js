import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const importDatabase = vi.hoisted(() => vi.fn());
const sectionDelete = vi.hoisted(() => vi.fn());

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    // Finish animations asynchronously, like the real implementation.
    animateOpacity : vi.fn((_ele, _start, _end, _options, callback) => Promise.resolve().then(() => callback?.())),
    flashBackground : vi.fn(),
}));
vi.mock('../../Client/Script/Commands.js', () => ({ ServerCommands : { importDatabase, sectionDelete } }));
vi.mock('../../Client/Script/DetachedModeManager.js', () => ({ DetachedMode : { showOverlay : vi.fn() } }));
vi.mock('../../Client/Script/MarkerBreakdownChart.js', () => ({ default : { GetBreakdown : vi.fn() } }));
vi.mock('../../Client/Script/PlexClientState.js', () => ({ PlexClientState : { activeSection : () => 1 } }));
vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));
vi.mock('../../Client/Script/Tooltip.js', () => ({
    default : {
        clearStaleTooltips : vi.fn(),
        dismiss : vi.fn(),
        onScroll : vi.fn(),
        setTooltip : vi.fn(),
    },
}));

import Overlay from '../../Client/Script/Overlay.js';
import SectionOptionsOverlay from '../../Client/Script/SectionOptionsOverlay.js';

/** Let pending overlay transitions finish. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/**
 * Click the overlay button with the given text.
 * @param {string} text */
function clickButton(text) {
    const button = [...document.querySelectorAll('#mainOverlay .button')].find(b => b.textContent === text);
    expect(button).toBeTruthy();
    button.click();
    return button;
}

/** @returns {Promise<SectionOptionsOverlay>} */
async function showMain() {
    const overlay = new SectionOptionsOverlay();
    overlay.show(document.createElement('button'));
    await settle();
    return overlay;
}

/** Returns a promise along with the functions that resolve/reject it. */
function pending() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe('SectionOptionsOverlay', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        importDatabase.mockReset();
        sectionDelete.mockReset();
        vi.spyOn(window, 'open').mockReturnValue(null);
    });

    afterEach(async () => {
        if (Overlay.showing()) {
            Overlay.dismiss();
            await settle();
        }

        vi.useRealTimers();
    });

    describe('export', () => {
        it('dismisses the export overlay after exporting', async () => {
            await showMain();
            clickButton('Export Markers');
            await settle();
            clickButton('Export');
            expect(window.open).toHaveBeenCalledWith('export/1');

            await vi.advanceTimersByTimeAsync(1000);
            expect(Overlay.showing()).toBe(false);
        });

        it.each([
            ['the main menu', 'Back', 'Section Options'],
            ['the import overlay', 'Import Markers', 'Marker Import'],
            ['the delete overlay', 'Delete All Markers', 'DANGER ZONE'],
        ])('does not dismiss %s opened right after exporting', async (_, secondClick, header) => {
            await showMain();
            clickButton('Export Markers');
            await settle();
            clickButton('Export');
            if (secondClick !== 'Back') {
                clickButton('Back');
                await settle();
            }

            clickButton(secondClick);
            await settle();

            await vi.advanceTimersByTimeAsync(1000);
            expect(Overlay.showing()).toBe(true);
            expect(document.querySelector('#mainOverlay h1, #mainOverlay h2').textContent).toBe(header);
        });
    });

    describe('import', () => {
        async function showImport() {
            await showMain();
            clickButton('Import Markers');
            await settle();
            Object.defineProperty(document.getElementById('databaseFile'), 'files', {
                value : [new File(['data'], 'markers.db')],
            });
        }

        it('only sends one request if Import is clicked multiple times', async () => {
            const request = pending();
            importDatabase.mockReturnValue(request.promise);
            await showImport();

            clickButton('Import');
            clickButton('Import');
            await settle();
            clickButton('Import');
            expect(importDatabase).toHaveBeenCalledTimes(1);

            request.resolve({ added : 5, identical : 0, ignored : 0, deleted : 0, modified : 0 });
            await settle();
            expect(document.getElementById('overlayMessage').textContent).toContain('Markers Added: 5');
        });

        it('allows importing again after a failure', async () => {
            const request = pending();
            importDatabase.mockReturnValue(request.promise);
            await showImport();

            const button = clickButton('Import');
            expect(button.classList.contains('disabled')).toBe(true);
            request.reject(new Error('Upload failed'));
            await settle();
            expect(button.classList.contains('disabled')).toBe(false);
        });
    });

    describe('delete all', () => {
        async function showDeleteAll() {
            await showMain();
            clickButton('Delete All Markers');
            await settle();
            document.getElementById('confirmDeleteAllText').value = 'DELETE';
        }

        it('only sends one request if Delete is clicked multiple times', async () => {
            const request = pending();
            sectionDelete.mockReturnValue(request.promise);
            await showDeleteAll();

            clickButton('Delete');
            clickButton('Delete');
            await settle();
            clickButton('Delete');
            expect(sectionDelete).toHaveBeenCalledTimes(1);

            request.resolve({ deleted : 10, backupDeleted : 2 });
            await settle();
            expect(document.getElementById('overlayMessage').textContent).toContain('Markers Deleted: 10');
        });

        it('allows deleting again after a failure', async () => {
            const request = pending();
            sectionDelete.mockReturnValue(request.promise);
            await showDeleteAll();

            const button = clickButton('Delete');
            expect(button.classList.contains('disabled')).toBe(true);
            request.reject(new Error('Delete failed'));
            await settle();
            expect(button.classList.contains('disabled')).toBe(false);
        });
    });
});
