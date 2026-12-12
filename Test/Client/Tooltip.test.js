import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let Tooltip;
let TooltipTextSize;

function defineValue(target, key, value) {
    Object.defineProperty(target, key, {
        configurable : true,
        value : value,
    });
}

function createFrame() {
    document.body.innerHTML = '<div id="plexFrame" tabindex="0"></div>';
    defineValue(document.body, 'clientWidth', 1200);
    defineValue(document.body, 'clientHeight', 900);
}

function configureTooltipElement() {
    const tooltip = document.querySelector('#tooltip');
    tooltip.style.borderLeftWidth = '1px';
    tooltip.style.borderRightWidth = '1px';
    defineValue(tooltip, 'clientWidth', 180);
    defineValue(tooltip, 'clientHeight', 60);
    return tooltip;
}

function createTarget(id='tooltipTarget') {
    const frame = document.querySelector('#plexFrame');
    const target = document.createElement('button');
    target.id = id;
    target.textContent = id;
    target.getBoundingClientRect = () => ({
        left : 100,
        right : 180,
        top : 80,
        bottom : 120,
        width : 80,
        height : 40,
    });

    frame.appendChild(target);
    return target;
}

function hover(target, clientX=200, clientY=120) {
    target.dispatchEvent(new MouseEvent('mousemove', {
        bubbles : true,
        clientX : clientX,
        clientY : clientY,
    }));
}

function mouseLeave(target, relatedTarget=null) {
    const event = new MouseEvent('mouseleave');
    Object.defineProperty(event, 'relatedTarget', {
        configurable : true,
        value : relatedTarget,
    });

    target.dispatchEvent(event);
}

async function loadTooltipModule() {
    vi.resetModules();
    ({ default : Tooltip, TooltipTextSize } = await import('../../Client/Script/Tooltip.js'));
}

describe('Tooltip', () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        await loadTooltipModule();
        createFrame();
        Tooltip.Setup();
        configureTooltipElement();
    });

    afterEach(() => {
        Tooltip?.dismiss?.();
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('shows delayed tooltips with the configured layout classes', () => {
        const target = createTarget();
        Tooltip.setTooltip(target, 'Hover tooltip', {
            delay : 25,
            maxWidth : 320,
            centered : true,
            noBreak : true,
            textSize : TooltipTextSize.Larger,
        });

        hover(target, 240, 160);
        vi.advanceTimersByTime(24);
        expect(Tooltip.active()).toBe(false);

        vi.advanceTimersByTime(1);
        const tooltip = document.querySelector('#tooltip');
        expect(Tooltip.active()).toBe(true);
        expect(tooltip.style.display).toBe('inline');
        expect(document.querySelector('#tooltipInner')?.innerText).toBe('Hover tooltip');
        expect(tooltip.style.maxWidth).toContain('320px');
        expect(tooltip.classList.contains('centered')).toBe(true);
        expect(tooltip.classList.contains('noBreak')).toBe(true);
        expect(tooltip.classList.contains('largerText')).toBe(true);
        expect(tooltip.classList.contains('tooltipSticky')).toBe(false);
    });

    it('never parses string tooltips as HTML', () => {
        const target = createTarget();
        const text = `<img src="x" onerror="alert('pwned')">`;
        Tooltip.setTooltip(target, text, { delay : 0 });

        const setter = vi.spyOn(Element.prototype, 'innerHTML', 'set');
        hover(target);
        vi.runOnlyPendingTimers();

        expect(Tooltip.active()).toBe(true);
        expect(document.querySelector('#tooltipInner')?.innerText).toBe(text);
        expect(setter).not.toHaveBeenCalled();
    });

    it('updates active sticky tooltips and only dismisses after leaving the tooltip', () => {
        const target = createTarget('stickyTarget');
        Tooltip.setTooltip(target, 'Initial tooltip', { delay : 0, sticky : true });

        hover(target, 220, 140);
        vi.runOnlyPendingTimers();

        const tooltip = document.querySelector('#tooltip');
        const updated = document.createElement('strong');
        updated.textContent = 'Updated content';
        Tooltip.setText(target, updated, { sticky : true });

        expect(Tooltip.active()).toBe(true);
        expect(tooltip.classList.contains('tooltipSticky')).toBe(true);
        expect(document.querySelector('#tooltipInner strong')?.textContent).toBe('Updated content');

        mouseLeave(target, tooltip);
        expect(Tooltip.active()).toBe(true);

        mouseLeave(tooltip);
        expect(Tooltip.active()).toBe(false);
    });

    it('uses at least a 500ms delay for focus-triggered tooltips', () => {
        const target = createTarget('focusTarget');
        Tooltip.setTooltip(target, 'Focus tooltip', { delay : 50 });

        target.dispatchEvent(new FocusEvent('focusin', { bubbles : true }));
        vi.advanceTimersByTime(499);
        expect(Tooltip.active()).toBe(false);

        vi.advanceTimersByTime(1);
        expect(Tooltip.active()).toBe(true);
        expect(document.querySelector('#tooltipInner')?.innerText).toBe('Focus tooltip');
    });

    it('dismisses active tooltips after a frame scroll', () => {
        const frame = document.querySelector('#plexFrame');
        const target = createTarget('scrollTarget');
        Tooltip.setTooltip(target, 'Scroll tooltip', { delay : 0 });

        hover(target, 180, 150);
        vi.runOnlyPendingTimers();
        expect(Tooltip.active()).toBe(true);

        frame.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(99);
        expect(Tooltip.active()).toBe(true);

        vi.advanceTimersByTime(1);
        expect(Tooltip.active()).toBe(false);
    });

    it('removeTooltip detaches listeners and dismisses active tooltips', () => {
        const target = createTarget('removeTarget');
        Tooltip.setTooltip(target, 'Remove tooltip', { delay : 0 });

        hover(target, 150, 150);
        vi.runOnlyPendingTimers();
        expect(Tooltip.active()).toBe(true);

        Tooltip.removeTooltip(target);
        expect(Tooltip.active()).toBe(false);

        hover(target, 150, 150);
        vi.runOnlyPendingTimers();
        expect(Tooltip.active()).toBe(false);
    });

    it('dismiss() explicitly removes the active tooltip', () => {
        const target = createTarget('dismissTarget');
        Tooltip.setTooltip(target, 'Explicit dismiss', { delay : 0 });

        hover(target, 150, 150);
        vi.runOnlyPendingTimers();
        expect(Tooltip.active()).toBe(true);

        Tooltip.dismiss();
        expect(Tooltip.active()).toBe(false);
    });

    it('setText without options keeps every option of the existing tooltip', () => {
        const target = createTarget('setTextOptions');
        Tooltip.setTooltip(target, 'Initial tooltip', {
            delay : 0,
            maxWidth : 320,
            centered : true,
            noBreak : true,
            textSize : TooltipTextSize.Smaller,
            sticky : true,
        });

        Tooltip.setText(target, 'Updated tooltip');

        hover(target, 220, 140);
        vi.runOnlyPendingTimers();

        const tooltip = document.querySelector('#tooltip');
        expect(Tooltip.active()).toBe(true);
        expect(document.querySelector('#tooltipInner')?.innerText).toBe('Updated tooltip');
        expect(tooltip.style.maxWidth).toContain('320px');
        expect(tooltip.classList.contains('centered')).toBe(true);
        expect(tooltip.classList.contains('noBreak')).toBe(true);
        expect(tooltip.classList.contains('smallerText')).toBe(true);
        expect(tooltip.classList.contains('tooltipSticky')).toBe(true);

        // Sticky tooltips stay up when the mouse moves from the target into the tooltip.
        mouseLeave(target, tooltip);
        expect(Tooltip.active()).toBe(true);
    });

    it('keeps centered tooltips inside the window', () => {
        const target = createTarget('centeredTarget');
        Tooltip.setTooltip(target, 'Centered tooltip', { delay : 0, centered : true });
        const tooltip = document.querySelector('#tooltip');

        // body width (1200) - (tooltip width (180) + window margin (10) + border (2))
        const maxLeft = 1200 - (180 + 10 + 2);

        hover(target, 1190, 150);
        vi.runOnlyPendingTimers();
        expect(Tooltip.active()).toBe(true);
        expect(parseInt(tooltip.style.left)).toBe(maxLeft);

        Tooltip.dismiss();
        hover(target, 20, 150);
        vi.runOnlyPendingTimers();
        expect(Tooltip.active()).toBe(true);
        expect(parseInt(tooltip.style.left)).toBe(0);

        // Away from the edges, the tooltip is still centered on the cursor.
        Tooltip.dismiss();
        hover(target, 500, 150);
        vi.runOnlyPendingTimers();
        expect(parseInt(tooltip.style.left)).toBe(500 - 90);
    });

    it('removeTooltip cancels a pending tooltip that has not been shown yet', () => {
        const target = createTarget('pendingRemove');
        Tooltip.setTooltip(target, 'Pending tooltip', { delay : 250 });

        hover(target, 150, 150);
        vi.advanceTimersByTime(100);
        expect(Tooltip.active()).toBe(false);

        Tooltip.removeTooltip(target);
        expect(target.hasAttribute('data-tt-id')).toBe(false);
        expect(() => vi.advanceTimersByTime(500)).not.toThrow();
        expect(Tooltip.active()).toBe(false);
        expect(document.querySelector('#tooltip').style.display).toBe('none');
    });

    it('removeTooltip cancels a pending focus tooltip', () => {
        const target = createTarget('pendingFocusRemove');
        Tooltip.setTooltip(target, 'Pending focus tooltip', { delay : 0 });

        target.dispatchEvent(new FocusEvent('focusin', { bubbles : true }));
        vi.advanceTimersByTime(100);
        Tooltip.removeTooltip(target);

        expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
        expect(Tooltip.active()).toBe(false);
    });

    it('removeTooltip on a nested target lets the parent tooltip show instead of throwing', () => {
        const parent = createTarget('parentTarget');
        const child = document.createElement('span');
        parent.appendChild(child);
        Tooltip.setTooltip(parent, 'Parent tooltip', { delay : 0 });
        Tooltip.setTooltip(child, 'Child tooltip', { delay : 0 });
        Tooltip.removeTooltip(child);

        // The event bubbles to the parent's listener, but its target is still the child.
        expect(() => {
            hover(child, 150, 150);
            vi.runOnlyPendingTimers();
        }).not.toThrow();
        expect(Tooltip.active()).toBe(true);
        expect(document.querySelector('#tooltipInner')?.innerText).toBe('Parent tooltip');
    });

    it('removeTooltip on a target without a tooltip is a clean no-op', () => {
        const target = createTarget('noTooltip');
        // Don't call setTooltip - just try to remove.
        let threw = false;
        try {
            Tooltip.removeTooltip(target);
        } catch (_e) {
            threw = true;
        }

        expect(threw).toBe(false);
        expect(Tooltip.active()).toBe(false);
    });
});
