import { describe, expect, it } from 'vitest';

import {
    AgnosticPurgeCache,
    PurgeCacheStatus,
    PurgedEpisode,
    PurgedMovie,
    PurgedMovieSection,
    PurgedServer,
    PurgedShow,
    PurgedTVSection,
} from '../../Client/Script/PurgedMarkerCache.js';

/**
 * Unit tests for the client-side purged marker hierarchy cache. The cache is a tree structure with parent
 * pointers and rollup counts - the things most worth testing: counts roll up to parents, removing a
 * marker removes empty groups, and deep clones don't share state with their original.
 */

/** Build a fake MarkerAction with the minimum fields used by the cache. */
function fakeMarker(id, parentId=100) {
    return { marker_id : id, parent_id : parentId, section_id : 1 };
}

describe('PurgedGroup count rollup', () => {
    it('adding a marker to an episode rolls up to season/show/section/server', () => {
        const server = new PurgedServer();
        const section = server.getOrAdd(1, false /*isMovie*/);
        const show = section.getOrAdd(10);
        const season = show.getOrAdd(20);
        const episode = season.getOrAdd(30);

        episode.addNewMarker(fakeMarker(1000, 30));
        episode.addNewMarker(fakeMarker(1001, 30));

        expect(episode.count).toBe(2);
        expect(season.count).toBe(2);
        expect(show.count).toBe(2);
        expect(section.count).toBe(2);
        expect(server.count).toBe(2);
    });

    it('removing all markers from an episode prunes empty groups from parents', () => {
        const server = new PurgedServer();
        const section = server.getOrAdd(1, false);
        const show = section.getOrAdd(10);
        const season = show.getOrAdd(20);
        const ep1 = season.getOrAdd(30);
        const ep2 = season.getOrAdd(31);

        ep1.addNewMarker(fakeMarker(100, 30));
        ep2.addNewMarker(fakeMarker(200, 31));
        expect(season.count).toBe(2);

        ep1.removeIfPresent(100);
        // ep1 should be removed from season's data.
        expect(season.data[30]).toBeUndefined();
        expect(season.data[31]).toBeDefined();
        expect(season.count).toBe(1);
    });

    it('sections are NOT pruned even when their count hits zero', () => {
        const server = new PurgedServer();
        const section = server.getOrAdd(1, false);
        const show = section.getOrAdd(10);
        const season = show.getOrAdd(20);
        const episode = season.getOrAdd(30);
        episode.addNewMarker(fakeMarker(1, 30));
        episode.removeIfPresent(1);

        expect(server.data[1]).toBeDefined(); // Section retained
        expect(section.count).toBe(0);
    });
});

describe('PurgedBaseItem.removeIfPresent', () => {
    it('is idempotent for unknown ids', () => {
        const episode = new PurgedEpisode(30);
        episode.addNewMarker(fakeMarker(1, 30));
        const initialCount = episode.count;

        episode.removeIfPresent(999999); // Unknown
        expect(episode.count).toBe(initialCount);
        expect(episode.data[1]).toBeDefined();
    });
});

describe('PurgedGroup.deepClone', () => {
    it('produces an independent copy', () => {
        const server = new PurgedServer();
        const section = server.getOrAdd(1, false);
        const show = section.getOrAdd(10);
        const season = show.getOrAdd(20);
        const episode = season.getOrAdd(30);
        episode.addNewMarker(fakeMarker(1, 30));

        const clone = server.deepClone();

        // Same counts
        expect(clone.count).toBe(server.count);
        // Different object identity
        expect(clone).not.toBe(server);
        expect(clone.data[1]).not.toBe(section);

        // Mutating the clone doesn't affect the original.
        const clonedEp = clone.data[1].data[10].data[20].data[30];
        clonedEp.removeIfPresent(1);
        expect(episode.count).toBe(1);
        expect(server.count).toBe(1);
        expect(clone.count).toBe(0);
    });

    it('parent pointers in the clone reference the cloned tree, not the original', () => {
        const server = new PurgedServer();
        const section = server.getOrAdd(1, false);
        const show = section.getOrAdd(10);
        show.addNewGroup(20);

        const clone = server.deepClone();
        const clonedSection = clone.data[1];
        const clonedShow = clonedSection.data[10];

        expect(clonedShow.parent).toBe(clonedSection);
        expect(clonedShow.parent).not.toBe(section);
    });
});

describe('PurgedMovie hierarchy', () => {
    it('movies are direct children of the section', () => {
        const server = new PurgedServer();
        const movieSection = server.getOrAdd(2, true /*isMovie*/);
        expect(movieSection).toBeInstanceOf(PurgedMovieSection);

        const movie = movieSection.getOrAdd(100);
        expect(movie).toBeInstanceOf(PurgedMovie);
        movie.addNewMarker(fakeMarker(7, 100));

        expect(movieSection.count).toBe(1);
        expect(server.count).toBe(1);
    });
});

describe('AgnosticPurgeCache', () => {
    it('lazySet only sets unset keys', () => {
        const cache = new AgnosticPurgeCache();
        const a = new PurgedShow(1);
        const b = new PurgedShow(1);
        cache.lazySet(1, a);
        cache.lazySet(1, b);
        expect(cache.get(1)).toBe(a);
    });

    it('remove clears the key so lazySet can store a new value', () => {
        const cache = new AgnosticPurgeCache();
        const a = new PurgedShow(1);
        const b = new PurgedShow(1);
        cache.lazySet(1, a);
        cache.remove(1);
        expect(cache.get(1)).toBeUndefined();
        cache.lazySet(1, b);
        expect(cache.get(1)).toBe(b);
    });
});

describe('PurgeCacheStatus', () => {
    it('starts uninitialized and becomes partially initialized on first update', () => {
        const show = new PurgedShow(1);
        expect(show.status).toBe(PurgeCacheStatus.Uninitialized);

        // Adding a child episode that has markers will trigger updateCount on the show.
        const season = show.getOrAdd(2);
        const episode = season.getOrAdd(3);
        episode.addNewMarker(fakeMarker(99, 3));

        expect(show.status).toBe(PurgeCacheStatus.PartiallyInitialized);
        expect(season.status).toBe(PurgeCacheStatus.PartiallyInitialized);
    });
});

describe('PurgedGroup.getAny/forEach', () => {
    it('getAny returns null when group is empty', () => {
        const show = new PurgedShow(1);
        expect(show.getAny()).toBeNull();
    });

    it('forEach visits every marker in the group hierarchy', () => {
        const section = new PurgedTVSection(1);
        const show = section.getOrAdd(10);
        const season = show.getOrAdd(20);
        const ep1 = season.getOrAdd(30);
        const ep2 = season.getOrAdd(31);
        ep1.addNewMarker(fakeMarker(1, 30));
        ep1.addNewMarker(fakeMarker(2, 30));
        ep2.addNewMarker(fakeMarker(3, 31));

        const visitedIds = [];
        section.forEach(m => visitedIds.push(m.marker_id));
        visitedIds.sort();
        expect(visitedIds).toEqual([1, 2, 3]);
    });
});
