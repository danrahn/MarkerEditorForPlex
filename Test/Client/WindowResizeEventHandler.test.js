import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let SetupWindowResizeEventHandler;
let addWindowResizedListener;
let isSmallScreen;
let resizeHandler = null;

function setBodyWidth(width) {
    Object.defineProperty(document.body, 'clientWidth', {
        configurable : true,
        value : width,
    });
}

describe('WindowResizeEventHandler', () => {
    beforeEach(async () => {
        vi.resetModules();
        resizeHandler = null;
        setBodyWidth(1024);
        vi.spyOn(window, 'addEventListener').mockImplementation((event, handler) => {
            if (event === 'resize') {
                resizeHandler = handler;
            }
        });

        ({ SetupWindowResizeEventHandler, addWindowResizedListener, isSmallScreen } =
            await import('../../Client/Script/WindowResizeEventHandler.js'));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('uses the real document body width for small-screen checks', () => {
        setBodyWidth(767);
        expect(isSmallScreen()).toBe(true);

        setBodyWidth(768);
        expect(isSmallScreen()).toBe(false);
    });

    it('only notifies listeners when the small-screen threshold is crossed', () => {
        const listener = vi.fn();
        addWindowResizedListener(listener);
        SetupWindowResizeEventHandler();

        expect(resizeHandler).toBeTypeOf('function');

        setBodyWidth(900);
        resizeHandler(new Event('resize'));
        expect(listener).not.toHaveBeenCalled();

        setBodyWidth(700);
        resizeHandler(new Event('resize'));
        expect(listener).toHaveBeenCalledOnce();

        setBodyWidth(500);
        resizeHandler(new Event('resize'));
        expect(listener).toHaveBeenCalledOnce();

        setBodyWidth(900);
        resizeHandler(new Event('resize'));
        expect(listener).toHaveBeenCalledTimes(2);
    });
});
