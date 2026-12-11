import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        addDismissEvent : vi.fn(),
        get : () => document.body,
        showing : () => true,
    },
}));

import { BulkActionRow, BulkActionTable } from '../../Client/Script/BulkActionCommon.js';

class TestRow extends BulkActionRow {
    update = vi.fn(() => { this.enabledLastUpdate = this.enabled; });

    build() {
        return this.buildRow(this.createCheckbox(true /*checked*/, this.id), `Row ${this.id}`);
    }

    checkbox() {
        return this.row.querySelector('input[type=checkbox]');
    }

    pressKey(key, options={}) {
        this.checkbox().dispatchEvent(new KeyboardEvent('keydown', { key : key, bubbles : true, ...options }));
    }
}

describe('BulkActionRow', () => {
    /** @type {BulkActionTable} */
    let table;
    /** @type {TestRow} */
    let row;

    beforeEach(() => {
        table = new BulkActionTable();
        table.buildTableHead('Name');
        for (const id of [1, 2]) {
            table.addRow(new TestRow(table, id));
        }

        document.body.appendChild(table.html());
        row = table.rows()[0];
    });

    /** Verify that the checkbox, the row, and the table all agree on whether the first row is checked. */
    const verifyChecked = checked => {
        expect(row.checkbox().checked).toBe(checked);
        expect(row.enabled).toBe(checked);
        expect(row.enabledLastUpdate).toBe(checked);
        expect(table.getIgnored()).toEqual(checked ? [] : [1]);
    };

    it('keeps the row state in sync when the checkbox is toggled with Enter', () => {
        row.pressKey('Enter');
        verifyChecked(false);
        expect(row.update).toHaveBeenCalledOnce();

        row.pressKey('Enter');
        verifyChecked(true);
        expect(row.update).toHaveBeenCalledTimes(2);
    });

    it('can be set programmatically after being toggled with Enter', () => {
        row.pressKey('Enter');
        row.setChecked(true);
        verifyChecked(true);

        row.pressKey('Enter');
        row.setChecked(false);
        verifyChecked(false);
    });

    it('does not select the row when the checkbox is toggled with Enter', () => {
        row.pressKey('Enter');
        expect(row.selected).toBe(false);
    });
});

describe('BulkActionTable selection', () => {
    /** @type {BulkActionTable} */
    let table;
    /** @type {TestRow[]} */
    let rows;

    beforeEach(() => {
        document.body.innerHTML = '';
        table = new BulkActionTable();
        table.buildTableHead('Name');
        for (const id of [1, 2, 3, 4]) {
            table.addRow(new TestRow(table, id));
        }

        document.body.appendChild(table.html());
        rows = table.rows();
    });

    const click = (row, options={}) => table.onRowClicked(new MouseEvent('click', options), row, false /*fromKeyboard*/);
    const selectedIds = () => rows.filter(r => r.selected).map(r => r.id);
    const multiSelect = () => document.querySelector('.multiSelectContainer');

    it('treats Shift+click with no previous selection as a plain click', () => {
        expect(() => click(rows[2], { shiftKey : true })).not.toThrow();
        expect(selectedIds()).toEqual([3]);
        expect(multiSelect().classList.contains('hidden')).toBe(true);

        // The clicked row becomes the anchor for the next Shift+click.
        click(rows[0], { shiftKey : true });
        expect(selectedIds()).toEqual([1, 2, 3]);
        expect(multiSelect().classList.contains('hidden')).toBe(false);
        expect(multiSelect().querySelector('span').innerText).toBe('[3]');
    });

    it('treats Shift+click after the selection was removed as a plain click', () => {
        click(rows[0]);
        click(rows[1], { shiftKey : true });
        expect(selectedIds()).toEqual([1, 2]);
        expect(multiSelect().classList.contains('hidden')).toBe(false);

        table.removeSelection();
        expect(multiSelect().classList.contains('hidden')).toBe(true);

        expect(() => click(rows[3], { shiftKey : true })).not.toThrow();
        expect(selectedIds()).toEqual([4]);
        expect(multiSelect().classList.contains('hidden')).toBe(true);

        click(rows[2], { shiftKey : true });
        expect(selectedIds()).toEqual([3, 4]);
        expect(multiSelect().classList.contains('hidden')).toBe(false);
        expect(multiSelect().querySelector('span').innerText).toBe('[2]');
    });
});
