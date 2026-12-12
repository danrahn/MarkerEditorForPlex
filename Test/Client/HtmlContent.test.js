import { beforeEach, describe, expect, it, vi } from 'vitest';

const sectionDelete = vi.hoisted(() => vi.fn());

vi.mock('../../Client/Script/AnimationHelpers.js', () => ({
    animate : vi.fn(),
    animateOpacity : vi.fn(),
    flashBackground : vi.fn(),
}));

vi.mock('../../Client/Script/Commands.js', () => ({ ServerCommands : { sectionDelete } }));
vi.mock('../../Client/Script/DetachedModeManager.js', () => ({ DetachedMode : {} }));
vi.mock('../../Client/Script/MarkerBreakdownChart.js', () => ({ default : {} }));
vi.mock('../../Client/Script/PlexClientState.js', () => ({ PlexClientState : { activeSection : () => 1 } }));

import { $a, $append, $b, $code, $div, $h, $i, $label, $li, $option, $p, $span, $sup, $td, $text, $th, $tr, $ul } from
    '../../Client/Script/HtmlHelpers.js';
import { errorMessage, errorToast } from '../../Client/Script/ErrorHandling.js';
import ButtonCreator from '../../Client/Script/ButtonCreator.js';
import { getSvgIcon } from '../../Client/Script/SVGHelper.js';
import Icons from '../../Client/Script/Icons.js';
import Overlay from '../../Client/Script/Overlay.js';
import SectionOptionsOverlay from '../../Client/Script/SectionOptionsOverlay.js';
import { ThemeColors } from '../../Client/Script/ThemeColors.js';

/**
 * Tests ensuring that strings are never treated as HTML unless explicitly requested, since
 * they often come from the Plex database (titles, library names, etc.) or server responses.
 */

/** A title that will run a script if it's ever treated as HTML. */
const Title = `Tom & Jerry <img src="x" onerror="alert('pwned')"> &lt;3 <b>Bold</b>`;

/**
 * Verify that `element` contains the given text and nothing else.
 * @param {HTMLElement} element
 * @param {string} text */
function verifyPlainText(element, text=Title) {
    expect(element.childElementCount).toBe(0);
    expect(element.textContent).toBe(text);
}

/** @type {{ [helper: string]: (content: string|Node) => HTMLElement }} */
const helpers = {
    $a      : content => $a(content, '#top'),
    $b      : content => $b(content),
    $code   : content => $code(content),
    $div    : content => $div({}, content),
    $h      : content => $h(1, content),
    $i      : content => $i({}, content),
    $label  : content => $label(content, 'id'),
    $li     : content => $li({}, content),
    $option : content => $option(content, 'value'),
    $p      : content => $p(content),
    $span   : content => $span(content),
    $sup    : content => $sup(content),
    $td     : content => $td(content),
    $th     : content => $th(content),
    $tr     : content => $tr({}, content),
    $ul     : content => $ul({}, content),
};

describe('Element content', () => {
    it.each(Object.entries(helpers))('%s displays strings as plain text', (_name, helper) => {
        // Images in detached elements still trigger onerror, so parsing and then removing HTML isn't good enough.
        const setter = vi.spyOn(Element.prototype, 'innerHTML', 'set');
        const element = helper(Title);
        expect(setter).not.toHaveBeenCalled();
        verifyPlainText(element);
    });

    it('displays strings in buttons as plain text', () => {
        verifyPlainText(ButtonCreator.textButton(Title, () => {}).querySelector('.buttonText'));
    });

    it('displays HTML entities as-is', () => {
        verifyPlainText($span('&times; &amp; &lt;'), '&times; &amp; &lt;');
    });

    it('displays numbers', () => {
        verifyPlainText($td(5), '5');
    });

    it('accepts text nodes', () => {
        verifyPlainText($span($text(Title)));
    });

    it('accepts elements', () => {
        const child = $span('Child');
        const parent = $div({}, child);
        expect(parent.childNodes).toHaveLength(1);
        expect(parent.firstChild).toBe(child);
    });

    it('parses HTML when explicitly requested', () => {
        const svg = $div(0, '<svg viewBox="0 0 16 16"><g></g></svg>', 0, { rawHtml : true }).firstChild;
        expect(svg).toBeInstanceOf(SVGElement);
        expect(svg.getAttribute('viewBox')).toBe('0 0 16 16');
        expect(svg.childElementCount).toBe(1);
    });

    it('displays SVG icons', async () => {
        const text = () => Promise.resolve('<svg viewBox="0 0 24 24"><path class="iconPath"/></svg>');
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok : true, text : text });

        const icon = $span(getSvgIcon(Icons.Confirm, ThemeColors.Green));
        await vi.waitFor(() => expect(icon.querySelector('svg .iconPath')).not.toBeNull());
        expect(icon.textContent).toBe('');
    });
});

describe('Messages', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div id="toastContainer"></div>';
    });

    /** Attach a basic overlay with the given children, without worrying about animations.
     * @param {...HTMLElement} children */
    function attachOverlay(...children) {
        document.body.appendChild(
            $append($div({ id : 'mainOverlay' }),
                $append($div({ id : 'overlayContainer' }), ...children),
                document.createElement('button')));
    }

    it('are plain text in Overlay.show', () => {
        const build = vi.spyOn(Overlay, 'build').mockResolvedValue();
        Overlay.show(Title);
        verifyPlainText(build.mock.lastCall[1]);
    });

    it('are plain text in Overlay.setMessage', () => {
        attachOverlay($div({ id : 'overlayMessage' }, $span('Old message')));
        Overlay.setMessage(Title);
        verifyPlainText(document.querySelector('#overlayMessage'));
    });

    it('are plain text in Overlay.replace', () => {
        attachOverlay($span('Old message'));
        Overlay.replace(Title);
        verifyPlainText(document.querySelector('#overlayContainer'));
    });

    it('are plain text in toasts', () => {
        errorToast(Title);
        verifyPlainText(document.querySelector('.toast'));
    });

    it('are plain text when the server cannot be reached', () => {
        const message = errorMessage(new TypeError('Failed to fetch'));
        expect(message).toContain('Failed to fetch. The server may have exited');
        expect(message).not.toMatch(/[<>]/);
    });

    it('still contain formatting when deleting section markers', async () => {
        vi.spyOn(Overlay, 'build').mockImplementation((_options, ...children) => document.body.replaceChildren(...children));
        sectionDelete.mockResolvedValue({ deleted : 12, backupDeleted : 34 });

        const clickButton = text => [...document.querySelectorAll('.button')].find(b => b.textContent === text).click();
        new SectionOptionsOverlay().show();
        clickButton('Delete All Markers');
        document.querySelector('#confirmDeleteAllText').value = 'DELETE';
        clickButton('Delete');

        await vi.waitFor(() => expect(document.querySelector('#overlayMessage h2')).not.toBeNull());
        const message = document.querySelector('#overlayMessage');
        expect(message.querySelector('h2').textContent).toBe('Section Delete Succeeded');
        expect(message.querySelectorAll('hr')).toHaveLength(1);
        expect(message.querySelectorAll('br')).toHaveLength(2);
        expect(message.textContent).toBe('Section Delete SucceededMarkers Deleted: 12Backup Entries Removed: 34');
    });
});
