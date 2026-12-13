import { beforeEach, describe, expect, it, vi } from 'vitest';

let MarkerTable;

function createParentRow() {
    const element = document.createElement('div');
    return {
        html : () => element,
        isMovie : () => true,
        scrollTableIntoView : vi.fn(),
        updateMarkerBreakdown : vi.fn(),
    };
}

function marker(id, start, end, markerType='intro') {
    return {
        id,
        start,
        end,
        markerType,
    };
}

async function loadMarkerTableModule() {
    vi.resetModules();
    vi.doMock('../../Client/Script/AnimationHelpers.js', () => ({
        animateOpacity : (_element, _start, _end, _duration, callback) => {
            callback?.();
            return Promise.resolve();
        },
        slideDown : (_element, _height, _duration, callback) => {
            callback?.();
            return Promise.resolve();
        },
        slideUp : (_element, _duration, callback) => {
            callback?.();
            return Promise.resolve();
        },
    }));
    vi.doMock('../../Client/Script/ClientSettings.js', () => ({
        ClientSettings : {
            useThumbnails : () => false,
        },
    }));
    vi.doMock('../../Client/Script/ErrorHandling.js', () => ({
        errorToast : vi.fn(),
    }));
    vi.doMock('../../Client/Script/WindowResizeEventHandler.js', () => ({
        isSmallScreen : () => false,
    }));
    vi.doMock('../../Client/Script/MarkerTable/MarkerTableActionsRow.js', () => ({
        MarkerTableActionsRow : class {
            #row = document.createElement('tr');

            constructor() {
                this.#row.className = 'actionsRow';
            }

            build() {
                return this.#row;
            }

            onMarkersUpdated() {}
        },
    }));
    vi.doMock('../../Client/Script/MarkerTable/MarkerTableRow.js', () => ({
        ExistingMarkerRow : class {
            #marker;
            #row = document.createElement('tr');

            constructor(rawMarker) {
                this.#marker = rawMarker;
                this.#row.className = 'markerRow';
                this.#row.dataset.markerId = String(rawMarker.id);
            }

            endTime() { return this.#marker.end; }
            forAdd() { return false; }
            markerId() { return this.#marker.id; }
            row() { return this.#row; }
            setBaseItem() {}
            startTime() { return this.#marker.start; }
            toggleStaticPreviews() { return [Promise.resolve()]; }
        },
        NewMarkerRow : class {
            #row = document.createElement('tr');

            editor() {
                return {
                    onEdit : vi.fn(),
                };
            }

            forAdd() { return true; }
            row() { return this.#row; }
            setBaseItem() {}
        },
    }));

    ({ MarkerTable } = await import('../../Client/Script/MarkerTable/MarkerTable.js'));
}

describe('MarkerTable', () => {
    beforeEach(async () => {
        document.body.innerHTML = '';
        await loadMarkerTableModule();
    });

    it('removes stale no-marker placeholders when the first marker is added', async () => {
        const parentRow = createParentRow();
        const table = MarkerTable.CreateMarkerTable([], parentRow, []);
        const tableBody = table.table().querySelector('tbody');
        const placeholder = tableBody.querySelector('.noMarkerRow');

        tableBody.appendChild(placeholder);
        await table.addMarker(marker(7, 1200, 2400), null);

        expect(tableBody.querySelector('.noMarkerRow')).toBeNull();
        expect(tableBody.querySelector('.actionsRow')).not.toBeNull();
        expect(tableBody.querySelector('[data-marker-id="7"]')).not.toBeNull();
        expect(parentRow.updateMarkerBreakdown).toHaveBeenCalledOnce();
    });

    it('does not duplicate the no-marker placeholder when deleting the final marker', () => {
        const parentRow = createParentRow();
        const table = MarkerTable.CreateMarkerTable([marker(5, 1000, 2000)], parentRow, []);
        const tableBody = table.table().querySelector('tbody');

        tableBody.insertBefore(document.createElement('tr'), tableBody.firstChild).className = 'noMarkerRow';
        table.deleteMarker(marker(5, 1000, 2000));

        expect(tableBody.querySelectorAll('.noMarkerRow')).toHaveLength(1);
    });

    it('drops rows from the previous initialization when lazyInit runs again', () => {
        const parentRow = createParentRow();
        const table = MarkerTable.CreateMarkerTable([marker(5, 1000, 2000)], parentRow, []);

        table.lazyInit([marker(6, 5000, 6000)], []);

        // The old marker is gone, so a range that only overlapped it must not overlap anything.
        expect(table.overlappingMarkers(-1, 1000, 2000)).toEqual([]);
        expect(table.overlappingMarkers(-1, 5500, 7000).map(m => m.id)).toEqual([6]);
    });

    describe('checkValues', () => {
        it('returns false when start equals end', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(5000, 5000)).toBe(false);
        });

        it('returns false when start is greater than end', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(10000, 5000)).toBe(false);
        });

        it('returns false when start or end is NaN', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(NaN, 1000)).toBe(false);
            expect(table.checkValues(0, NaN)).toBe(false);
        });

        it('returns true for a valid range', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(1000, 5000)).toBe(true);
        });

        it('does not show an error for overlap, since the user can choose how to resolve it', async () => {
            const { errorToast } = await import('../../Client/Script/ErrorHandling.js');
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([marker(5, 1000, 5000)], parentRow, []);
            expect(table.checkValues(4000, 8000)).toBe(true);
            expect(errorToast).not.toHaveBeenCalled();
        });
    });

    describe('overlappingMarkers', () => {
        const overlapIds = (table, ...args) => table.overlappingMarkers(...args).map(m => m.id);

        it('returns the markers a new range overlaps', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([marker(5, 1000, 5000), marker(6, 7000, 9000)], parentRow, []);
            expect(overlapIds(table, -1 /*new add*/, 4000, 8000)).toEqual([5, 6]);
            expect(overlapIds(table, -1 /*new add*/, 4000, 6000)).toEqual([5]);
        });

        it('ignores the marker being edited', () => {
            const parentRow = createParentRow();
            const existing = marker(5, 1000, 5000);
            const table = MarkerTable.CreateMarkerTable([existing], parentRow, []);
            // Editing the same marker (id=5) to a slightly different range doesn't overlap anything.
            expect(overlapIds(table, 5, 2000, 6000)).toEqual([]);
        });

        it('allows a new range that is fully before/after an existing marker', () => {
            const parentRow = createParentRow();
            const existing = marker(5, 5000, 10000);
            const table = MarkerTable.CreateMarkerTable([existing], parentRow, []);
            expect(overlapIds(table, -1, 0, 4999)).toEqual([]); // Strictly before
            expect(overlapIds(table, -1, 10001, 12000)).toEqual([]); // Strictly after
        });

        it('includes markers that touch the range, matching the server', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([marker(5, 5000, 10000), marker(6, 20000, 30000)], parentRow, []);
            expect(overlapIds(table, -1, 10000, 12000)).toEqual([5]); // Add starting at an existing end
            expect(overlapIds(table, -1, 2000, 5000)).toEqual([5]); // Add ending at an existing start
            expect(overlapIds(table, 6, 10000, 25000)).toEqual([5]); // Edit starting at another marker's end
            expect(overlapIds(table, 5, 6000, 20000)).toEqual([6]); // Edit ending at another marker's start
            expect(overlapIds(table, 5, 5000, 19999)).toEqual([]); // Edit touching only its own bounds
        });

        it('includes markers of any type, matching the server', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable(
                [marker(5, 5000, 10000, 'credits'), marker(6, 20000, 30000, 'commercial')], parentRow, []);
            expect(overlapIds(table, -1, 9000, 21000)).toEqual([5, 6]);
        });
    });
});
