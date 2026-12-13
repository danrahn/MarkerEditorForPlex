import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addLongPressListener } from '../../Client/Script/LongPressHandler.js';

/**
 * Dispatch a fake touch event, since jsdom doesn't support TouchEvent.
 * @param {HTMLElement} element
 * @param {string} type
 * @param {{ clientX: number, clientY: number }[]} touches */
function touch(element, type, touches = []) {
    const event = new Event(type);
    Object.defineProperty(event, 'touches', { value : touches });
    element.dispatchEvent(event);
}

describe('LongPressHandler', () => {
    let element;
    let callback;

    beforeEach(() => {
        vi.useFakeTimers();
        element = document.createElement('div');
        document.body.appendChild(element);
        callback = vi.fn();
        addLongPressListener(element, callback);
    });

    afterEach(() => {
        element.remove();
        vi.useRealTimers();
    });

    it('fires after a one second single touch', () => {
        touch(element, 'touchstart', [{ clientX : 10, clientY : 10 }]);
        vi.advanceTimersByTime(1000);
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(element);
    });

    it('does not fire if the touch ends early', () => {
        touch(element, 'touchstart', [{ clientX : 10, clientY : 10 }]);
        vi.advanceTimersByTime(500);
        touch(element, 'touchend');
        vi.advanceTimersByTime(1000);
        expect(callback).not.toHaveBeenCalled();
    });

    it('does not fire if the touch is cancelled', () => {
        touch(element, 'touchstart', [{ clientX : 10, clientY : 10 }]);
        vi.advanceTimersByTime(500);
        touch(element, 'touchcancel');
        vi.advanceTimersByTime(1000);
        expect(callback).not.toHaveBeenCalled();
    });

    it('does not let a pending timer fire early for a new touch', () => {
        touch(element, 'touchstart', [{ clientX : 10, clientY : 10 }]);
        vi.advanceTimersByTime(500);
        // No touchend/touchcancel for the first touch, then a new touch starts.
        touch(element, 'touchstart', [{ clientX : 50, clientY : 50 }]);
        vi.advanceTimersByTime(600);
        expect(callback).not.toHaveBeenCalled();
        vi.advanceTimersByTime(400);
        expect(callback).toHaveBeenCalledTimes(1);
    });
});
