import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import VersionManager from '../../Client/Script/VersionManager.js';

/** @type {{ finish: () => Promise<void> }[]} */
let animations = [];
const originalAnimate = Element.prototype.animate;

function defineValue(target, key, value) {
    Object.defineProperty(target, key, {
        configurable : true,
        value : value,
    });
}

function installAnimateMock() {
    animations = [];
    Object.defineProperty(Element.prototype, 'animate', {
        configurable : true,
        writable : true,
        value : function(_keyframes, _options) {
            const listeners = new Map();
            const animation = {
                addEventListener(event, handler) {
                    listeners.set(event, handler);
                    return animation;
                },
            };

            animations.push({
                finish : async () => {
                    await listeners.get('finish')?.();
                },
            });

            return animation;
        },
    });
}

async function finishAnimation(index=0) {
    await animations[index]?.finish();
}

function createFrame() {
    document.body.innerHTML = '<div id="plexFrame"></div>';
    defineValue(document.body, 'clientWidth', 1200);
}

describe('VersionManager', () => {
    beforeEach(() => {
        localStorage.clear();
        createFrame();
        installAnimateMock();
    });

    afterEach(() => {
        vi.restoreAllMocks();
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

    it('renders an update banner for newer releases and opens the latest release URL', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : 'v1.3.1', html_url : 'https://example.test/v1.3.1' },
                { tag_name : 'v1.4.0-beta.1', html_url : 'https://example.test/v1.4.0-beta.1' },
                { tag_name : 'v1.4.0', html_url : 'https://example.test/v1.4.0' },
            ]),
        });
        const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

        await VersionManager.CheckForUpdates('v1.3.0');

        const updateBar = document.querySelector('#updateBar');
        expect(updateBar).not.toBeNull();
        expect(document.querySelector('#updateString')?.textContent).toContain('1.4.0');
        expect(document.querySelector('#updateString')?.textContent).toContain('3 versions ahead of 1.3.0');

        const releaseButton = [...updateBar.querySelectorAll('.buttonText')].find(node => node.textContent === 'Go to Release');
        releaseButton.closest('.button').dispatchEvent(new MouseEvent('click', { bubbles : true }));
        await finishAnimation();

        expect(openSpy).toHaveBeenCalledWith('https://example.test/v1.4.0', '_blank', 'noreferrer');
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('persists the selected ignore timing for the current version', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : 'v2.0.0', html_url : 'https://example.test/v2.0.0' },
            ]),
        });
        vi.spyOn(Date, 'now').mockReturnValue(1700000000000);

        await VersionManager.CheckForUpdates('1.9.0');

        const remindSelect = document.querySelector('#updateRemind');
        remindSelect.value = '3';
        const ignoreButton = [...document.querySelectorAll('.buttonText')].find(node => node.textContent === 'Ignore for Now');

        ignoreButton.closest('.button').dispatchEvent(new MouseEvent('click', { bubbles : true }));
        await finishAnimation();

        expect(JSON.parse(localStorage.getItem('updateCheckSettings'))).toEqual({
            '1.9.0' : {
                ignoreType : 3,
                ignoreDate : 1700000000000,
            },
        });
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('skips GitHub fetches when the current version is ignored forever', async () => {
        localStorage.setItem('updateCheckSettings', JSON.stringify({
            '1.9.0' : {
                ignoreType : 4,
                ignoreDate : 1700000000000,
            },
        }));
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        await VersionManager.CheckForUpdates('1.9.0');

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('ignores malformed localStorage data and silent fetch failures', async () => {
        localStorage.setItem('updateCheckSettings', '{bad json');
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));

        await expect(VersionManager.CheckForUpdates('1.0.0')).resolves.toBeUndefined();
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('does not show update banner when current version is newer than the latest release', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : 'v1.0.0', html_url : 'https://example.test/v1.0.0' },
            ]),
        });

        await VersionManager.CheckForUpdates('v2.0.0');
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('does not show update banner when current version equals the latest release', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : 'v1.5.0', html_url : 'https://example.test/v1.5.0' },
            ]),
        });

        await VersionManager.CheckForUpdates('1.5.0');
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('handles an empty release list gracefully', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([]),
        });

        await VersionManager.CheckForUpdates('1.0.0');
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('skips check when timed ignore has not yet expired', async () => {
        // Ignore for 7 days = ignoreType=2, ignoreDate=now.
        const now = 1700000000000;
        localStorage.setItem('updateCheckSettings', JSON.stringify({
            '1.0.0' : { ignoreType : 2, ignoreDate : now },
        }));
        vi.spyOn(Date, 'now').mockReturnValue(now + 1000 * 60 * 60); // 1 hour later
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        await VersionManager.CheckForUpdates('1.0.0');

        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
        'v2.10.0-nightly',
        '2.10.3.4',
        'v2.10.0-rc1',
        'v2.10.0-beta.1.5',
    ])('treats release tag %s with trailing content as invalid', async tag => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : tag, html_url : 'https://example.test/bad' },
            ]),
        });

        await VersionManager.CheckForUpdates('2.9.0');
        expect(document.querySelector('#updateBar')).toBeNull();
    });

    it('does not check for updates when the current version has trailing content', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        await VersionManager.CheckForUpdates('2.9.0-nightly');

        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('still accepts every documented version format', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : 'v3.0.0-alpha', html_url : 'https://example.test/a' },
                { tag_name : 'v3.0.0-alpha.2', html_url : 'https://example.test/a2' },
                { tag_name : 'v3.0.0-beta', html_url : 'https://example.test/b' },
                { tag_name : '3.0.0-beta.2', html_url : 'https://example.test/b2' },
                { tag_name : 'v3.0.0-rc.1', html_url : 'https://example.test/rc1' },
                { tag_name : 'v3.0.0', html_url : 'https://example.test/r' },
            ]),
        });

        await VersionManager.CheckForUpdates('2.9.1-beta');

        expect(document.querySelector('#updateString')?.textContent).toBe('New version (3.0.0) available, 6 versions ahead of 2.9.1-beta');
    });

    it('never renders release tags as HTML', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            json : () => Promise.resolve([
                { tag_name : 'v2.0.0<img src=x>', html_url : 'https://example.test/bad' },
                { tag_name : 'v1.1.0', html_url : 'https://example.test/v1.1.0' },
            ]),
        });

        await VersionManager.CheckForUpdates('1.0.0');

        const updateString = document.querySelector('#updateString');
        expect(updateString.querySelector('img')).toBeNull();
        expect(updateString.textContent).toBe('New version (1.1.0) available, 1 version ahead of 1.0.0');
    });
});
