import { beforeEach, describe, expect, it, vi } from 'vitest';

const SvgText = '<svg viewBox="0 0 24 24"><path class="iconPath"/></svg>';

let getSvgIcon;

/** Load a fresh copy of SVGHelper so each test starts with empty caches. */
async function loadSvgHelper() {
    vi.resetModules();
    ({ getSvgIcon } = await import('../../Client/Script/SVGHelper.js'));
}

/** Let pending fetch/promise callbacks run. */
async function flushPromises() {
    for (let i = 0; i < 5; ++i) {
        await new Promise(resolve => { setTimeout(resolve, 0); });
    }
}

/**
 * Create a minimal fetch Response.
 * @param {string} body
 * @param {number} status */
function response(body, status=200) {
    return { ok : status >= 200 && status < 300, status : status, text : () => Promise.resolve(body) };
}

describe('getSvgIcon', () => {
    beforeEach(async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await loadSvgHelper();
    });

    it('replaces the placeholder with the fetched icon', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(SvgText));
        const parent = document.createElement('span');
        parent.appendChild(getSvgIcon('Confirm', 'Green', { class : 'extra' }));
        await vi.waitFor(() => expect(parent.querySelector('svg .iconPath')).not.toBeNull());

        const svg = parent.querySelector('svg');
        expect(svg.classList.contains('extra')).toBe(true);
        expect(svg.classList.contains('themeIconGreen')).toBe(true);

        // Now cached, no new request.
        const cached = getSvgIcon('Confirm', 'Red');
        expect(cached.querySelector('.iconPath')).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('retries after a failed fetch instead of waiting forever', async () => {
        const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
        const fetchSpy = vi.spyOn(globalThis, 'fetch')
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValue(response(SvgText));

        const first = document.createElement('span');
        first.appendChild(getSvgIcon('Confirm', 'Green'));
        await flushPromises();

        // Failed request leaves the (empty) placeholder in place.
        expect(first.querySelector('svg')).not.toBeNull();
        expect(first.querySelector('.iconPath')).toBeNull();
        expect(disconnect).toHaveBeenCalledTimes(1);

        const second = document.createElement('span');
        second.appendChild(getSvgIcon('Confirm', 'Green'));
        await vi.waitFor(() => expect(second.querySelector('svg .iconPath')).not.toBeNull());
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('does not cache error responses', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(response('Internal Server Error', 500))
            .mockResolvedValue(response(SvgText));

        const first = document.createElement('span');
        first.appendChild(getSvgIcon('Confirm', 'Green'));
        await flushPromises();
        expect(first.querySelector('.iconPath')).toBeNull();

        const second = document.createElement('span');
        expect(() => second.appendChild(getSvgIcon('Confirm', 'Green'))).not.toThrow();
        await vi.waitFor(() => expect(second.querySelector('svg .iconPath')).not.toBeNull());
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('does not cache a successful response that is not an SVG', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(response(''))
            .mockResolvedValue(response(SvgText));

        getSvgIcon('Confirm', 'Green');
        await flushPromises();

        const second = document.createElement('span');
        expect(() => second.appendChild(getSvgIcon('Confirm', 'Green'))).not.toThrow();
        await vi.waitFor(() => expect(second.querySelector('svg .iconPath')).not.toBeNull());
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
});
