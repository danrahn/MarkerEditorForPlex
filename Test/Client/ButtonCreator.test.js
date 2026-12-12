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

describe('ButtonCreator dynamic buttons', () => {
    let resizeHandler = null;

    function setBodyWidth(width) {
        Object.defineProperty(document.body, 'clientWidth', {
            configurable : true,
            value : width,
        });
    }

    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn(() => new Promise(noop)));
        resizeHandler = null;
        setBodyWidth(1024);
        vi.spyOn(window, 'addEventListener').mockImplementation((event, handler) => {
            if (event === 'resize') {
                resizeHandler = handler;
            }
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        delete document.body.clientWidth;
    });

    it('updates buttons that were detached when the small-screen threshold was crossed', async () => {
        const { SetupWindowResizeEventHandler } = await import('../../Client/Script/WindowResizeEventHandler.js');
        const { default : FreshButtonCreator } = await import('../../Client/Script/ButtonCreator.js');
        const { default : FreshTooltip } = await import('../../Client/Script/Tooltip.js');
        SetupWindowResizeEventHandler();
        FreshButtonCreator.Setup();

        const holder = document.createElement('div');
        document.body.appendChild(holder);
        const button = FreshButtonCreator.dynamicButton('Edit', Icons.Edit, ThemeColors.Primary, noop);
        holder.appendChild(button);
        const buttonText = button.querySelector('.buttonText');
        expect(buttonText.classList.contains('hidden')).toBe(false);

        // Detach (as a cached marker table is between searches), then shrink the window.
        holder.removeChild(button);
        const setTooltip = vi.spyOn(FreshTooltip, 'setTooltip');
        setBodyWidth(500);
        resizeHandler(new Event('resize'));

        // Reattach: the button should reflect the small screen.
        holder.appendChild(button);
        expect(buttonText.classList.contains('hidden')).toBe(true);
        expect(setTooltip).toHaveBeenCalledOnce();
        expect(setTooltip.mock.calls[0][0]).toBe(button);

        holder.remove();
    });
});
