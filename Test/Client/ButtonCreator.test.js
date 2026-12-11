import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ButtonCreator from '../../Client/Script/ButtonCreator.js';
import Icons from '../../Client/Script/Icons.js';
import { ThemeColors } from '../../Client/Script/ThemeColors.js';

const noop = () => {};

describe('ButtonCreator.setIcon', () => {
    beforeEach(() => {
        // Icons are fetched from the server; never resolve so the placeholder SVG stays in place.
        vi.stubGlobal('fetch', vi.fn(() => new Promise(noop)));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('replaces the icon of an icon button', () => {
        const button = ButtonCreator.fullButton('Edit', Icons.Edit, ThemeColors.Primary, noop);
        const oldSvg = button.querySelector('svg');
        expect(oldSvg).not.toBeNull();

        ButtonCreator.setIcon(button, Icons.Confirm, ThemeColors.Green);
        const newSvg = button.querySelector('svg');
        expect(newSvg).not.toBeNull();
        expect(newSvg).not.toBe(oldSvg);
    });

    it('does nothing for a button without an icon', () => {
        const button = ButtonCreator.textButton('Text only', noop);
        const html = button.innerHTML;
        const setIcon = () => ButtonCreator.setIcon(button, Icons.Confirm, ThemeColors.Green);
        expect(setIcon).not.toThrow();
        expect(button.innerHTML).toBe(html);
    });

    it('does nothing for a missing button', () => {
        const setIcon = () => ButtonCreator.setIcon(null, Icons.Confirm, ThemeColors.Green);
        expect(setIcon).not.toThrow();
    });
});
