import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { animate, animateOpacity, flashBackground, slideDown, slideUp } from '../../Client/Script/AnimationHelpers.js';
import { BaseLog, ConsoleLog } from '../../Shared/ConsoleLog.js';
import { Attributes } from '../../Client/Script/DataAttributes.js';

/**
 * @typedef {{
 *  element: Element,
 *  keyframes: Keyframe[]|PropertyIndexedKeyframes,
 *  options: any,
 *  finish: () => Promise<void>
 * }} AnimationRecord
 */

/** @type {AnimationRecord[]} */
let animationRecords = [];
const originalAnimate = Element.prototype.animate;

function installAnimateMock() {
    animationRecords = [];
    const animateStub = {
        animate(keyframes, options) {
            const listeners = new Map();
            const animation = {
                addEventListener(event, handler) {
                    listeners.set(event, handler);
                    return animation;
                },
            };

            animationRecords.push({
                element : this,
                keyframes : keyframes,
                options : options,
                finish : async function() {
                    await listeners.get('finish')?.();
                },
            });

            return animation;
        },
    };

    Object.defineProperty(Element.prototype, 'animate', {
        configurable : true,
        writable : true,
        value : animateStub.animate,
    });
}

async function finishAnimation(index=0) {
    await animationRecords[index].finish();
}

describe('AnimationHelpers', () => {
    beforeEach(() => {
        installAnimateMock();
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

    it('flashBackground animates a looked-up element and waits for the callback', async () => {
        const target = document.createElement('button');
        target.id = 'flashTarget';
        target.style.backgroundColor = 'red';
        document.body.appendChild(target);
        const callback = vi.fn(async () => {});

        let resolved = false;
        const promise = flashBackground('flashTarget', '#abcdef', 250, callback).then(() => {
            resolved = true;
        });

        expect(animationRecords).toHaveLength(1);
        expect(animationRecords[0].element).toBe(target);
        expect(animationRecords[0].keyframes).toEqual([
            { backgroundColor : 'red' },
            { backgroundColor : '#abcdef', offset : 0.25 },
            { backgroundColor : '#abcdef', offset : 0.75 },
            { backgroundColor : 'red' },
        ]);
        expect(animationRecords[0].options).toEqual({ duration : 250 });
        expect(resolved).toBe(false);

        await finishAnimation();
        await promise;

        expect(callback).toHaveBeenCalledOnce();
        expect(resolved).toBe(true);
    });

    it('flashBackground resolves cleanly when the target element is missing', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await flashBackground('missingButton', '#fff');

        expect(animationRecords).toHaveLength(0);
        expect(warn).toHaveBeenCalled();
    });

    it('animateOpacity preserves the final opacity when noReset is enabled', async () => {
        const target = document.createElement('div');
        document.body.appendChild(target);
        const callback = vi.fn(async () => {});

        const promise = animateOpacity(target, 1, 0.25, { duration : 100, noReset : true }, callback);

        expect(animationRecords[0].keyframes).toEqual({ opacity : [1, 0.25] });
        expect(animationRecords[0].options).toEqual({ duration : 100, noReset : true });

        await finishAnimation();
        await promise;

        expect(target.style.opacity).toBe('0.25');
        expect(callback).toHaveBeenCalledOnce();
    });

    it('animateOpacity removes the element when passed a boolean callback', async () => {
        const target = document.createElement('div');
        document.body.appendChild(target);

        const promise = animateOpacity(target, 0, 1, 100, true);
        await finishAnimation();
        await promise;

        expect(document.body.contains(target)).toBe(false);
    });

    it('slideUp measures height, animates, and clears temporary attributes', async () => {
        const target = document.createElement('div');
        target.style.overflow = 'scroll';
        target.getBoundingClientRect = () => ({ height : 42 });
        document.body.appendChild(target);

        const promise = slideUp(target, { duration : 300 });

        expect(target.style.height).toBe('42px');
        expect(target.style.overflow).toBe('hidden');
        expect(target.getAttribute(Attributes.PropReset('height'))).toBe('');
        expect(target.getAttribute(Attributes.PropReset('overflow'))).toBe('scroll');
        expect(animationRecords[0].keyframes).toEqual([
            { opacity : 1, height : '42px', easing : 'ease-out' },
            { opacity : 0, height : '0px' },
        ]);

        await finishAnimation();
        await promise;

        expect(target.style.height).toBe('');
        expect(target.style.overflow).toBe('scroll');
        expect(target.hasAttribute(Attributes.PropReset('height'))).toBe(false);
        expect(target.hasAttribute(Attributes.PropReset('overflow'))).toBe(false);
    });

    it('slideDown can preserve the final image height when noReset is enabled', async () => {
        const target = document.createElement('img');
        target.height = 24;
        target.style.overflow = 'clip';
        document.body.appendChild(target);

        const promise = slideDown(target, '64px', { duration : 120, noReset : true });

        expect(target.style.overflow).toBe('hidden');
        expect(target.getAttribute(Attributes.PropReset('height'))).toBe('24px');
        expect(target.getAttribute(Attributes.PropReset('overflow'))).toBe('clip');
        expect(animationRecords[0].keyframes).toEqual([
            { opacity : 0, height : '0px', easing : 'ease-out' },
            { opacity : 1, height : '64px' },
        ]);

        await finishAnimation();
        await promise;

        expect(target.height).toBe(64);
        expect(target.style.height).toBe('');
        expect(target.style.overflow).toBe('clip');
        expect(target.hasAttribute(Attributes.PropReset('height'))).toBe(false);
        expect(target.hasAttribute(Attributes.PropReset('overflow'))).toBe(false);
    });

    it('slideUp restores an image\'s original height when noReset is not set', async () => {
        const target = document.createElement('img');
        target.height = 120;
        document.body.appendChild(target);

        const promise = slideUp(target, 120);
        expect(animationRecords[0].keyframes[0].height).toBe('120px');

        await finishAnimation();
        await promise;

        expect(target.height).toBe(120);
        expect(target.style.height).toBe('');
        expect(target.hasAttribute(Attributes.PropReset('height'))).toBe(false);
        target.remove();
    });

    it('animate forwards keyframes and resolves after its callback completes', async () => {
        const target = document.createElement('div');
        document.body.appendChild(target);
        const callback = vi.fn(async () => {});

        const promise = animate(target, [{ opacity : 0 }, { opacity : 1 }], 150, callback);

        expect(animationRecords[0].keyframes).toEqual([{ opacity : 0 }, { opacity : 1 }]);
        expect(animationRecords[0].options).toBe(150);

        await finishAnimation();
        await promise;

        expect(callback).toHaveBeenCalledOnce();
    });

    it('animate logs the element and its parameters', () => {
        const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
        const target = document.createElement('div');
        const onFinish = () => {};

        const oldLevel = BaseLog.getLevel();
        BaseLog.setLevel(ConsoleLog.Level.TMI);
        try {
            animate(target, [{ opacity : 0 }], 150, onFinish);
        } finally {
            BaseLog.setLevel(oldLevel);
        }

        expect(debug).toHaveBeenCalledOnce();
        const args = debug.mock.calls[0];
        expect(args[0]).toContain('method=animate; keyframes=[{"opacity":0}]; duration=150; callback=onFinish; element=');
        expect(args).toContain(target);
    });
});
