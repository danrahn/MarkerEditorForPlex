import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        addDismissEvent : vi.fn(),
        get : () => null,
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
