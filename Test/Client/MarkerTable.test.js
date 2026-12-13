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

function marker(id, start, end) {
    return {
        id : id,
        start : start,
        end : end,
        markerType : 'intro',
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

        // The old marker is gone, so a range that only overlapped it must be valid.
        expect(table.checkValues(-1, 1000, 2000)).toBe(true);
        expect(table.checkValues(-1, 5500, 7000)).toBe(false);
    });

    describe('checkValues', () => {
        it('returns false when start equals end', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(-1, 5000, 5000)).toBe(false);
        });

        it('returns false when start is greater than end', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(-1, 10000, 5000)).toBe(false);
        });

        it('returns false when start or end is NaN', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(-1, NaN, 1000)).toBe(false);
            expect(table.checkValues(-1, 0, NaN)).toBe(false);
        });

        it('returns true for a non-overlapping range on an empty table', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([], parentRow, []);
            expect(table.checkValues(-1, 1000, 5000)).toBe(true);
        });

        it('returns false when the new range overlaps an existing marker', () => {
            const parentRow = createParentRow();
            const existing = marker(5, 1000, 5000);
            const table = MarkerTable.CreateMarkerTable([existing], parentRow, []);
            // Try to add a marker that overlaps the existing one.
            expect(table.checkValues(-1 /*new add*/, 4000, 8000)).toBe(false);
        });

        it('allows editing a marker to a range that overlaps only with itself', () => {
            const parentRow = createParentRow();
            const existing = marker(5, 1000, 5000);
            const table = MarkerTable.CreateMarkerTable([existing], parentRow, []);
            // Editing the same marker (id=5) to a slightly different range should succeed.
            expect(table.checkValues(5, 2000, 6000)).toBe(true);
        });

        it('allows a new range that is fully before/after an existing marker', () => {
            const parentRow = createParentRow();
            const existing = marker(5, 5000, 10000);
            const table = MarkerTable.CreateMarkerTable([existing], parentRow, []);
            expect(table.checkValues(-1, 0, 4999)).toBe(true); // Strictly before
            expect(table.checkValues(-1, 10001, 12000)).toBe(true); // Strictly after
        });

        it('rejects ranges that touch an existing marker, matching the server', () => {
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([marker(5, 5000, 10000), marker(6, 20000, 30000)], parentRow, []);
            expect(table.checkValues(-1, 10000, 12000)).toBe(false); // Add starting at an existing end
            expect(table.checkValues(-1, 2000, 5000)).toBe(false); // Add ending at an existing start
            expect(table.checkValues(6, 10000, 25000)).toBe(false); // Edit starting at another marker's end
            expect(table.checkValues(5, 6000, 20000)).toBe(false); // Edit ending at another marker's start
            expect(table.checkValues(5, 5000, 19999)).toBe(true); // Edit touching only its own bounds
        });

        it('does not call an edited marker a new marker in the overlap message', async () => {
            const { errorToast } = await import('../../Client/Script/ErrorHandling.js');
            const parentRow = createParentRow();
            const table = MarkerTable.CreateMarkerTable([marker(5, 5000, 10000), marker(6, 20000, 30000)], parentRow, []);
            expect(table.checkValues(6, 9000, 25000)).toBe(false);
            expect(errorToast).toHaveBeenCalledOnce();
            const message = errorToast.mock.calls[0][0].textContent;
            expect(message).toContain('This marker overlaps [');
            expect(message).not.toContain('New marker');
        });
    });
});
