import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/Commands.js', () => ({
    ServerCommands : {},
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : () => document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
}));

import { MarkerAddStickySettings } from '../../Client/Script/StickySettings/index.js';
import { MarkerEdit } from '../../Client/Script/MarkerTable/MarkerEdit.js';
import { MarkerType } from '../../Shared/MarkerType.js';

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
