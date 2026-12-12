import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    slideDown : vi.fn(),
    slideUp : vi.fn(),
}));

vi.mock('../../Client/Script/SVGHelper.js', () => ({
    getSvgIcon : (_icon, _color, attributes) => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        for (const [key, value] of Object.entries(attributes ?? {})) {
            svg.setAttribute(key, value);
        }

        return svg;
    },
}));

vi.mock('../../Client/Script/Overlay.js', () => ({
    default : {
        get : () => document.getElementById('overlayContainer'),
    },
}));

import { HelpSection, HelpSections } from '../../Client/Script/HelpSections.js';
import { slideDown, slideUp } from '../../Client/Script/AnimationHelpers.js';

/** Add the time input help to a fake overlay container, mimicking HelpOverlay. */
function showTimeInputHelp() {
    const container = document.createElement('div');
    container.id = 'overlayContainer';
    container.appendChild(HelpSections.Get(HelpSection.TimeInput));
    document.body.appendChild(container);
    return container;
}

/**
 * Subsections of the time input help, in DOM order. Looked up by position, since
 * both top-level subsections currently share the same id.
 * @enum */
const Sub = {
    Methods : 0,
    Expressions : 1,
    Shortcuts : 2,
};

/** @param {number} sub */
const subsection = sub => document.querySelectorAll('#overlayContainer .helpSubsection')[sub];
/** @param {number} sub */
const headerOf = sub => subsection(sub).querySelector(':scope > .expandableHeader');
/** @param {number} sub */
const expandableOf = sub => subsection(sub).querySelector(':scope > .expandable');
/** @param {number} sub */
const isCollapsed = sub => headerOf(sub).querySelector('.expandIcon').classList.contains('collapsed');

describe('HelpSections', () => {
    beforeEach(() => {
        slideDown.mockReset();
        slideUp.mockReset();
        slideDown.mockImplementation(async (_ele, _height, _options, callback) => { await callback?.(); });
        slideUp.mockImplementation(async (_ele, _options, callback) => { await callback?.(); });
        HelpSections.Reset();
    });

    it('does not hide a section that was re-expanded before its collapse animation finished', () => {
        showTimeInputHelp();
        headerOf(Sub.Shortcuts).click();
        expect(isCollapsed(Sub.Shortcuts)).toBe(false);
        expect(expandableOf(Sub.Shortcuts).classList.contains('hidden')).toBe(false);

        // Hold the collapse animation so it finishes after the section is expanded again.
        let finishSlideUp;
        slideUp.mockImplementationOnce((_ele, _options, callback) => { finishSlideUp = callback; });
        headerOf(Sub.Shortcuts).click();
        expect(isCollapsed(Sub.Shortcuts)).toBe(true);

        headerOf(Sub.Shortcuts).click();
        expect(isCollapsed(Sub.Shortcuts)).toBe(false);

        finishSlideUp();
        expect(expandableOf(Sub.Shortcuts).classList.contains('hidden')).toBe(false);
    });

    it('skips hidden nested sections when navigating down', () => {
        showTimeInputHelp();
        headerOf(Sub.Methods).focus();
        headerOf(Sub.Methods).dispatchEvent(new KeyboardEvent('keyup', { key : 'ArrowDown', bubbles : true }));
        expect(document.activeElement).toBe(headerOf(Sub.Shortcuts));
    });

    it('skips hidden nested sections when navigating up', () => {
        showTimeInputHelp();
        headerOf(Sub.Shortcuts).focus();
        headerOf(Sub.Shortcuts).dispatchEvent(new KeyboardEvent('keyup', { key : 'ArrowUp', bubbles : true }));
        expect(document.activeElement).toBe(headerOf(Sub.Methods));
    });

    it('expands all sections when ctrl+clicking directly on a header\'s expand icon', () => {
        showTimeInputHelp();
        expect(isCollapsed(Sub.Methods)).toBe(true);
        expect(isCollapsed(Sub.Shortcuts)).toBe(true);

        const icon = headerOf(Sub.Methods).querySelector('.expandIcon');
        icon.dispatchEvent(new MouseEvent('click', { ctrlKey : true, bubbles : true }));
        expect(isCollapsed(Sub.Methods)).toBe(false);
        expect(isCollapsed(Sub.Expressions)).toBe(false);
        expect(isCollapsed(Sub.Shortcuts)).toBe(false);
    });

    it('navigates into nested sections that are visible', () => {
        showTimeInputHelp();
        headerOf(Sub.Methods).click();
        headerOf(Sub.Methods).focus();
        headerOf(Sub.Methods).dispatchEvent(new KeyboardEvent('keyup', { key : 'ArrowDown', bubbles : true }));
        expect(document.activeElement).toBe(headerOf(Sub.Expressions));
    });
});
