import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Toast, ToastType } from '../../Client/Script/Toast.js';

const originalAnimate = Element.prototype.animate;

/**
 * jsdom doesn't implement Element.animate, so install a stub that fires 'finish' on the next tick. */
function installAnimateMock() {
    Object.defineProperty(Element.prototype, 'animate', {
        configurable : true,
        writable : true,
        value : function() {
            const animation = {
                addEventListener(event, handler) {
                    if (event === 'finish') {
                        setTimeout(handler, 0);
                    }

                    return animation;
                },
            };

            return animation;
        },
    });
}

/**
 * Wait for the given promise to settle, failing if it takes too long.
 * @param {Promise<any>} promise */
function settlesQuickly(promise) {
    return Promise.race([
        promise.then(() => 'settled', () => 'settled'),
        new Promise(r => { setTimeout(() => r('timedOut'), 500); }),
    ]);
}

describe('Toast', () => {
    beforeEach(() => {
        installAnimateMock();
        const container = document.createElement('div');
        container.id = 'toastContainer';
        document.body.appendChild(container);
    });

    afterEach(() => {
        if (originalAnimate) {
            Object.defineProperty(Element.prototype, 'animate', {
                configurable : true,
                writable : true,
                value : originalAnimate,
            });
        } else {
            delete Element.prototype.animate;
        }
    });

    it('show dismisses the toast once the promise resolves', async () => {
        const onResolve = vi.fn();
        const toast = new Toast(ToastType.Info, 'Working...');
        const result = await settlesQuickly(toast.show({ promise : Promise.resolve(), minDuration : 0, onResolve : onResolve }));

        expect(result).toBe('settled');
        expect(onResolve).toHaveBeenCalledTimes(1);
        expect(document.querySelector('#toastContainer').children).toHaveLength(0);
    });

    it('show still dismisses the toast and settles if the promise rejects', async () => {
        const onResolve = vi.fn();
        const toast = new Toast(ToastType.Info, 'Working...');
        // Reject after show() starts waiting on the promise, like a failed server request would.
        const promise = new Promise((_, reject) => { setTimeout(() => reject(new Error('fail')), 20); });
        const result = await settlesQuickly(toast.show({ promise : promise, minDuration : 0, onResolve : onResolve }));

        expect(result).toBe('settled');
        expect(onResolve).not.toHaveBeenCalled();
        expect(document.querySelector('#toastContainer').children).toHaveLength(0);
    });

    it('show still dismisses the toast and settles if onResolve throws', async () => {
        const toast = new Toast(ToastType.Info, 'Working...');
        const onResolve = () => { throw new Error('fail'); };

        const result = await settlesQuickly(toast.show({ promise : Promise.resolve(), minDuration : 0, onResolve : onResolve }));

        expect(result).toBe('settled');
        expect(document.querySelector('#toastContainer').children).toHaveLength(0);
    });
});
