import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    $,
    $$,
    $a,
    $append,
    $clear,
    $div,
    $id,
    $mobileBreak,
    $node,
    $svg,
    $svgText,
    toggleClass,
} from '../../Client/Script/HtmlHelpers.js';

function dispatchTouchEvent(target, type, touches) {
    const event = new Event(type, { bubbles : true });
    Object.defineProperty(event, 'touches', {
        configurable : true,
        value : touches,
    });

    target.dispatchEvent(event);
}

describe('HtmlHelpers', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('creates external anchors with safe defaults and leaves fragment links alone', () => {
        const link = $a('Project docs', 'https://example.com/docs');
        const fragment = $a('Jump to top', '#top');

        expect(link.tagName).toBe('A');
        expect(link.textContent).toBe('Project docs');
        expect(link.getAttribute('href')).toBe('https://example.com/docs');
        expect(link.getAttribute('rel')).toBe('noreferrer');
        expect(link.getAttribute('target')).toBe('_blank');
        expect(fragment.getAttribute('href')).toBe('#top');
        expect(fragment.getAttribute('rel')).toBeNull();
        expect(fragment.getAttribute('target')).toBeNull();
    });

    it('appends child elements and binds event listeners', () => {
        const onClick = vi.fn();
        const child = $div({ class : 'child' }, 'Inner content');
        const holder = $div({ class : 'outer' }, child, { click : onClick });
        const root = $append($div({ id : 'root' }), 'Leading text ', holder);

        document.body.appendChild(root);
        holder.dispatchEvent(new MouseEvent('click', { bubbles : true }));

        expect(document.querySelector('#root .child')?.textContent).toBe('Inner content');
        expect(document.querySelector('#root')?.textContent).toContain('Leading text');
        expect(onClick).toHaveBeenCalledOnce();
    });

    it('supports selector helpers and core element utilities', () => {
        const root = $div({ id : 'root' });
        const child = $div({ id : 'child', class : 'item' }, 'Child');
        const sibling = $div({ class : 'item' }, 'Sibling');

        $append(root, child, sibling, $mobileBreak());
        document.body.appendChild(root);

        expect($('#child')).toBe(child);
        expect($$('.item')).toBe(child);
        expect($('.item')).toHaveLength(2);
        expect($id('child')).toBe(child);

        const textNode = $node('plain text');
        expect(textNode.nodeType).toBe(Node.TEXT_NODE);
        expect(root.querySelector('.mobileBreak')?.tagName).toBe('SPAN');

        toggleClass(root, 'enabled', true);
        expect(root.classList.contains('enabled')).toBe(true);
        toggleClass(root, 'enabled', false);
        expect(root.classList.contains('enabled')).toBe(false);

        $clear(root);
        expect(root.childElementCount).toBe(0);
        expect(root.textContent).toBe('');
    });

    it('creates SVG nodes in the SVG namespace', () => {
        const svg = $svg({ viewBox : '0 0 10 10' });

        expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');
        expect(svg.getAttribute('viewBox')).toBe('0 0 10 10');
    });

    it('creates SVG text nodes with the given content and attributes', () => {
        const text = $svgText('Chart title', { x : '50%', 'text-anchor' : 'middle' });

        expect(text.namespaceURI).toBe('http://www.w3.org/2000/svg');
        expect(text.tagName).toBe('text');
        expect(text.textContent).toBe('Chart title');
        expect(text.getAttribute('x')).toBe('50%');
        expect(text.getAttribute('text-anchor')).toBe('middle');
    });

    it('supports multiple event listeners with a bound thisArg', () => {
        const name = 'context';
        const context = {
            name,
            first(target, event) {
                expect(this).toBe(context);
                expect(target.id).toBe('eventTarget');
                expect(event.type).toBe('click');
            },
            second(target, event) {
                expect(this).toBe(context);
                expect(target.id).toBe('eventTarget');
                expect(event.type).toBe('click');
            },
        };
        const first = vi.spyOn(context, 'first');
        const second = vi.spyOn(context, 'second');

        const target = $div(
            { id : 'eventTarget' },
            'Bound event target',
            { click : [context.first, context.second] },
            { thisArg : context });
        document.body.appendChild(target);

        target.dispatchEvent(new MouseEvent('click', { bubbles : true }));

        expect(first).toHaveBeenCalledOnce();
        expect(second).toHaveBeenCalledOnce();
    });

    it('supports custom longpress listeners through the shared event helper', () => {
        vi.useFakeTimers();

        const onLongPress = vi.fn();
        const target = $div({ id : 'longPressTarget' }, 'Hold me', { longpress : onLongPress });
        document.body.appendChild(target);

        dispatchTouchEvent(target, 'touchstart', [{ clientX : 10, clientY : 15 }]);
        vi.advanceTimersByTime(999);
        expect(onLongPress).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(onLongPress).toHaveBeenCalledOnce();
        expect(onLongPress).toHaveBeenCalledWith(target);
    });

    it('$append silently skips null and undefined children', () => {
        const root = $div({ id : 'mixedAppend' });
        $append(root, null, $div({ class : 'real' }, 'A'), undefined, $div({ class : 'real' }, 'B'));

        const reals = root.querySelectorAll('.real');
        expect(reals).toHaveLength(2);
        expect(reals[0].textContent).toBe('A');
        expect(reals[1].textContent).toBe('B');
    });

    it('toggleClass adds or removes based on the boolean third argument', () => {
        const el = $div({ id : 'toggleTest' });
        toggleClass(el, 'active', true);
        expect(el.classList.contains('active')).toBe(true);

        toggleClass(el, 'active', false);
        expect(el.classList.contains('active')).toBe(false);

        // Falsy condition removes (consistent with the docstring).
        el.classList.add('active');
        toggleClass(el, 'active', undefined);
        expect(el.classList.contains('active')).toBe(false);
    });

    it('$clear removes all children including text nodes', () => {
        const root = $div({ id : 'clearTest' }, 'leading text', $div({ class : 'inner' }, 'inner'));
        $clear(root);
        expect(root.childNodes.length).toBe(0);
        expect(root.textContent).toBe('');
    });

    it('$node converts a string to a text node and other values pass through', () => {
        const textNode = $node('hello');
        expect(textNode.nodeType).toBe(Node.TEXT_NODE);
        expect(textNode.textContent).toBe('hello');

        const div = document.createElement('div');
        expect($node(div)).toBe(div);
    });
});

