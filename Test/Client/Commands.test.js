import { describe, expect, it, vi } from 'vitest';

import { BulkMarkerResolveType } from '../../Shared/PlexTypes.js';
import { CustomEvents } from '../../Client/Script/CustomEvents.js';
import FetchError from '../../Client/Script/FetchError.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

function mockJsonResponse(payload, ok=true, status=200) {
    return {
        ok : ok,
        status : status,
        json : () => Promise.resolve(payload),
    };
}

describe('Commands', () => {
    it('posts JSON requests to the expected endpoint', async () => {
        const sections = [{ id : 1, name : 'TV' }];
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse(sections));

        const result = await ServerCommands.getSections();

        expect(result).toEqual(sections);

        const [url, init] = fetchSpy.mock.calls[0];
        expect(url.href).toBe('http://localhost/get_sections');
        expect(init).toMatchObject({
            method : 'POST',
            headers : { accept : 'application/json' },
        });
        expect(Object.prototype.hasOwnProperty.call(init, 'body')).toBe(false);
    });

    it('sends body-based requests as FormData', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ success : true }));
        const markers = { 10 : { start : 1500, end : 4500 } };

        await ServerCommands.bulkAddCustom('intro', 123, 7, markers);

        const [, init] = fetchSpy.mock.calls[0];
        const entries = Object.fromEntries(init.body.entries());
        expect(entries).toEqual({
            type : 'intro',
            id : '123',
            resolveType : '7',
            markers : JSON.stringify(markers),
        });
    });

    it('sends ignorePurge ids in the request body instead of the URL', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ success : true }));
        const purgedIds = Array.from({ length : 3000 }, (_, i) => 1000000 + i);

        await ServerCommands.ignorePurge(purgedIds, [], 4);

        const [url, init] = fetchSpy.mock.calls[0];
        expect(url.pathname).toBe('/ignore_purge');
        expect(url.search).toBe('');
        const entries = Object.fromEntries(init.body.entries());
        expect(entries).toEqual({
            purgedIds : purgedIds.join(','),
            readdedIds : '',
            sectionId : '4',
        });
    });

    it('serializes bulk-add dry-run defaults into the query string', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ applied : false }));

        await ServerCommands.checkBulkAdd(456);

        const [url] = fetchSpy.mock.calls[0];
        expect(url.searchParams.get('id')).toBe('456');
        expect(url.searchParams.get('start')).toBe('0');
        expect(url.searchParams.get('end')).toBe('0');
        expect(url.searchParams.get('resolveType')).toBe(String(BulkMarkerResolveType.DryRun));
        expect(url.searchParams.get('ignored')).toBe('');
        expect(url.searchParams.get('type')).toBe('intro');
    });

    it('serializes shift options and ignored markers into the query string', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ applied : true }));

        await ServerCommands.shift(99, -250, 800, 3, true, [11, 15, 18]);

        const [url] = fetchSpy.mock.calls[0];
        expect(url.searchParams.get('id')).toBe('99');
        expect(url.searchParams.get('startShift')).toBe('-250');
        expect(url.searchParams.get('endShift')).toBe('800');
        expect(url.searchParams.get('applyTo')).toBe('3');
        expect(url.searchParams.get('force')).toBe('1');
        expect(url.searchParams.get('ignored')).toBe('11,15,18');
    });

    it('dispatches the paused event and returns a pending promise when the server is suspended', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ Error : 'Server is suspended' }));
        const pausedHandler = vi.fn();
        window.addEventListener(CustomEvents.ServerPaused, pausedHandler);

        const promise = ServerCommands.getSections();
        await Promise.resolve();
        await Promise.resolve();

        expect(pausedHandler).toHaveBeenCalledTimes(1);

        let settled = false;
        void promise.then(() => {
            settled = true;
        }, () => {
            settled = true;
        });
        await Promise.resolve();

        expect(settled).toBe(false);
        window.removeEventListener(CustomEvents.ServerPaused, pausedHandler);
    });

    it('wraps error payloads in FetchError', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ Error : 'Request failed' }));

        let err;
        try {
            await ServerCommands.getSections();
        } catch (ex) {
            err = ex;
        }

        expect(err).toBeInstanceOf(FetchError);
        expect(err.message).toBe('Request failed');
    });

    it('wraps transport failures in FetchError', async () => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));

        let err;
        try {
            await ServerCommands.getSections();
        } catch (ex) {
            err = ex;
        }

        expect(err).toBeInstanceOf(FetchError);
        expect(err.message).toBe('network down');
    });

    describe('detached mode commands', () => {
        it('detachedStart posts to the detached_start endpoint with no body', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ active : true }));
            await ServerCommands.detachedStart();
            const [url] = fetchSpy.mock.calls[0];
            expect(url.href).toContain('/detached_start');
        });

        it('detachedStatus posts to detached_status', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ active : false }));
            await ServerCommands.detachedStatus();
            const [url] = fetchSpy.mock.calls[0];
            expect(url.href).toContain('/detached_status');
        });

        it('detachedCommit posts to detached_commit', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ success : true }));
            await ServerCommands.detachedCommit();
            const [url] = fetchSpy.mock.calls[0];
            expect(url.href).toContain('/detached_commit');
        });

        it('detachedDiscard posts to detached_discard', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ success : true }));
            await ServerCommands.detachedDiscard();
            const [url] = fetchSpy.mock.calls[0];
            expect(url.href).toContain('/detached_discard');
        });

        it('detachedCommitPreview serializes includeLive=1 by default', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({}));
            await ServerCommands.detachedCommitPreview();
            const [url] = fetchSpy.mock.calls[0];
            expect(url.href).toContain('/detached_commit_preview');
            expect(url.searchParams.get('includeLive')).toBe('1');
        });

        it('detachedCommitPreview serializes includeLive=0 when called with false', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({}));
            await ServerCommands.detachedCommitPreview(false);
            const [url] = fetchSpy.mock.calls[0];
            expect(url.searchParams.get('includeLive')).toBe('0');
        });

        it('detachedCommit omits resolution when not provided', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ success : true }));
            await ServerCommands.detachedCommit();
            const [url] = fetchSpy.mock.calls[0];
            expect(url.searchParams.has('resolution')).toBe(false);
        });

        it('detachedCommit serializes the conflict resolution', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ success : true }));
            await ServerCommands.detachedCommit('overwrite');
            const [url] = fetchSpy.mock.calls[0];
            expect(url.searchParams.get('resolution')).toBe('overwrite');
        });

        it('detachedCommitPreview serializes the conflict resolution', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({}));
            await ServerCommands.detachedCommitPreview(true, 'merge');
            const [url] = fetchSpy.mock.calls[0];
            expect(url.searchParams.get('includeLive')).toBe('1');
            expect(url.searchParams.get('resolution')).toBe('merge');
        });

        it('detachedUndoChange serializes the markerId in the query string', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ markerId : 42 }));
            await ServerCommands.detachedUndoChange(42);
            const [url] = fetchSpy.mock.calls[0];
            expect(url.href).toContain('/detached_undo_change');
            expect(url.searchParams.get('markerId')).toBe('42');
        });
    });

    describe('error response details', () => {
        it('handles JSON parse failures on the response gracefully', async () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue({
                ok : false,
                status : 502,
                json : () => Promise.reject(new Error('Bad JSON')),
            });

            let err;
            try {
                await ServerCommands.getSections();
            } catch (ex) {
                err = ex;
            }

            expect(err).toBeInstanceOf(FetchError);
        });

        it('redirects to login.html relative to the base URL on 401', async () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse({ Error : 'Unauthorized' }, false, 401));
            const fakeWindow = { location : { href : 'http://localhost/markers/index.html' } };
            vi.stubGlobal('window', fakeWindow);

            try {
                await ServerCommands.getSections();
            } catch {
                // Expected FetchError
            } finally {
                vi.unstubAllGlobals();
            }

            expect(String(fakeWindow.location)).toBe('http://localhost/markers/login.html?expired=1');
        });

        it('throws FetchError when result is null', async () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockJsonResponse(null));

            let err;
            try {
                await ServerCommands.getSections();
            } catch (ex) {
                err = ex;
            }

            expect(err).toBeInstanceOf(FetchError);
        });
    });
});
