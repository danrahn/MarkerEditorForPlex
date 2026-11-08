import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

import MarkerBreakdown from '../../Shared/MarkerBreakdown.js';
import { MarkerCache } from '../../Server/MarkerCacheManager.js';
import { MarkerEnum } from '../../Shared/MarkerType.js';
import { PostCommands } from '../../Shared/PostCommands.js';

/**
 * Tests for MarkerCacheManager. The cache is built at server startup when extendedMarkerStats is enabled,
 * and is mutated implicitly by add/edit/delete commands. These tests exercise both the implicit
 * modifiers (markerExists/baseItemExists/getTopLevelStats/etc.) and the base methods that the command
 * handlers call (addMarkerToCache/removeMarkerFromCache/nukeSection).
 */
export default class MarkerCacheManagerTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.cacheReflectsSeededMarkers,
            this.markerExistsReturnsTrueForSeededIds,
            this.baseItemExistsHandlesKnownAndUnknownIds,
            this.addMarkerUpdatesCache,
            this.deleteMarkerUpdatesCache,
            this.editMarkerLeavesCountsUnchanged,
            this.getTopLevelStatsReturnsBreakdownForShow,
            this.getTopLevelStatsReturnsBreakdownForMovie,
            this.getTopLevelStatsReturnsFalseForUnknownId,
            this.getSectionOverviewMatchesAggregateStats,
            this.nukeSectionRemovesAllMatchingMarkers,
            this.reinitializeRebuildsFromDatabase,
        ];
    }

    className() { return 'MarkerCacheManagerTest'; }

    setupConfig() {
        this.createConfig({
            features : {
                extendedMarkerStats : true,
                previewThumbnails : false,
            }
        });
    }

    /**
     * The cache should be populated with the seeded markers at server startup.
     * Seeded markers: 6 TV + 5 movie = 11 total. */
    cacheReflectsSeededMarkers() {
        const tvBreakdown = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getSectionOverview(1));
        TestHelpers.verify(tvBreakdown.totalMarkers() === 6,
            `Expected 6 markers in TV section after startup, found ${tvBreakdown.totalMarkers()}.`);

        const movieBreakdown = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getSectionOverview(2));
        TestHelpers.verify(movieBreakdown.totalMarkers() === 5,
            `Expected 5 markers in Movies section after startup, found ${movieBreakdown.totalMarkers()}.`);
    }

    /**
     * markerExists() should return true for every seeded marker id, false for unknown ids. */
    markerExistsReturnsTrueForSeededIds() {
        const seededIds = [
            TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1.Id,
            TestBase.DefaultMetadata.Show3.Season1.Episode1.Marker1.Id,
            TestBase.DefaultMetadata.Movie2.Marker1.Id,
            TestBase.DefaultMetadata.Movie3.Marker1.Id,
        ];

        for (const id of seededIds) {
            TestHelpers.verify(MarkerCache.markerExists(id) === true,
                `Expected MarkerCache.markerExists(${id}) to be true.`);
        }

        TestHelpers.verify(MarkerCache.markerExists(999999) === false,
            `Expected MarkerCache.markerExists for an unknown id to return false.`);
    }

    /**
     * baseItemExists() should be true for any episode or movie in the seeded database, false for shows/seasons/unknowns. */
    baseItemExistsHandlesKnownAndUnknownIds() {
        // Known episode (a base item)
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode2.Id;
        TestHelpers.verify(MarkerCache.baseItemExists(episodeId) === true,
            `Expected baseItemExists(${episodeId}) for a seeded episode to be true.`);

        // Known movie (also a base item)
        const movieId = TestBase.DefaultMetadata.Movie2.Id;
        TestHelpers.verify(MarkerCache.baseItemExists(movieId) === true,
            `Expected baseItemExists(${movieId}) for a seeded movie to be true.`);

        // Show id is NOT a base item
        const showId = TestBase.DefaultMetadata.Show1.Id;
        TestHelpers.verify(MarkerCache.baseItemExists(showId) === false,
            `Expected baseItemExists(${showId}) for a show id to be false (shows aren't base items).`);

        // Unknown id
        TestHelpers.verify(MarkerCache.baseItemExists(999999) === false,
            'Expected baseItemExists for an unknown id to be false.');
    }

    /**
     * Adding a marker via the API should propagate to the cache (markerExists + breakdown counts). */
    async addMarkerUpdatesCache() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const showId = TestBase.DefaultMetadata.Show1.Id;
        const beforeTotal = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(showId) || {})
            .totalMarkers();

        const newMarker = await this.addMarker(episodeId, 1000, 5000, 'intro');

        TestHelpers.verify(MarkerCache.markerExists(newMarker.id),
            `Expected newly-added marker ${newMarker.id} to be in the cache.`);

        const afterTotal = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(showId) || {})
            .totalMarkers();
        TestHelpers.verify(afterTotal === beforeTotal + 1,
            `Expected Show1 marker count to increase by 1 (${beforeTotal} -> ${afterTotal}).`);
    }

    /**
     * Deleting a marker via the API should remove it from the cache. */
    async deleteMarkerUpdatesCache() {
        const showId = TestBase.DefaultMetadata.Show3.Id;
        const markerId = TestBase.DefaultMetadata.Show3.Season1.Episode2.Marker2.Id;
        TestHelpers.verify(MarkerCache.markerExists(markerId),
            `Precondition failed: expected seeded marker ${markerId} to be in cache.`);

        const beforeTotal = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(showId) || {})
            .totalMarkers();

        await this.send(PostCommands.DeleteMarker, { id : markerId });

        TestHelpers.verify(!MarkerCache.markerExists(markerId),
            `Expected deleted marker ${markerId} to no longer be in the cache.`);

        const afterTotal = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(showId) || {})
            .totalMarkers();
        TestHelpers.verify(afterTotal === beforeTotal - 1,
            `Expected Show3 marker count to decrease by 1 (${beforeTotal} -> ${afterTotal}).`);
    }

    /**
     * Editing a marker's timings/type should leave the per-show marker count unchanged. */
    async editMarkerLeavesCountsUnchanged() {
        const showId = TestBase.DefaultMetadata.Show1.Id;
        const marker = TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1;

        const beforeTotal = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(showId) || {})
            .totalMarkers();

        // Shift timings and verify the count stays the same.
        await this.editMarker(marker.Id, marker.Start + 1000, marker.End + 1000, marker.Type, marker.Final);

        TestHelpers.verify(MarkerCache.markerExists(marker.Id),
            `Expected edited marker ${marker.Id} to remain in cache.`);

        const afterTotal = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(showId) || {})
            .totalMarkers();
        TestHelpers.verify(afterTotal === beforeTotal,
            `Expected Show1 marker count to remain ${beforeTotal} after edit, found ${afterTotal}.`);
    }

    /**
     * getTopLevelStats for a show should match the actual seeded marker count. */
    getTopLevelStatsReturnsBreakdownForShow() {
        const showId = TestBase.DefaultMetadata.Show3.Id;
        const breakdown = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getTopLevelStats(showId));
        // Show3 has 5 seeded markers (1 + 3 + 1 across its 3 episodes).
        TestHelpers.verify(breakdown.totalMarkers() === 5,
            `Expected Show3 totalMarkers=5, found ${breakdown.totalMarkers()}.`);
        TestHelpers.verify(breakdown.totalIntros() === 3,
            `Expected Show3 totalIntros=3, found ${breakdown.totalIntros()}.`);
        TestHelpers.verify(breakdown.totalCredits() === 2,
            `Expected Show3 totalCredits=2, found ${breakdown.totalCredits()}.`);
    }

    /**
     * getTopLevelStats for a movie should match the seeded marker count. */
    getTopLevelStatsReturnsBreakdownForMovie() {
        const movieId = TestBase.DefaultMetadata.Movie2.Id;
        const breakdown = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getTopLevelStats(movieId));
        // Movie2 has 4 seeded markers (1 intro, 2 credits, 1 ad/commercial).
        TestHelpers.verify(breakdown.totalMarkers() === 4,
            `Expected Movie2 totalMarkers=4, found ${breakdown.totalMarkers()}.`);
    }

    /**
     * getTopLevelStats for an unknown metadata id returns false (and logs an error internally). */
    getTopLevelStatsReturnsFalseForUnknownId() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const result = MarkerCache.getTopLevelStats(999999);
        TestHelpers.verify(result === false,
            `Expected getTopLevelStats(unknown id) to return false, found ${JSON.stringify(result)}.`);
    }

    /**
     * The sum of all show/movie breakdowns in a section should equal the section overview. */
    getSectionOverviewMatchesAggregateStats() {
        const tvSection = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getSectionOverview(1));
        const show1 = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(TestBase.DefaultMetadata.Show1.Id) || {});
        const show3 = new MarkerBreakdown()
            .initFromRawBreakdown(MarkerCache.getTopLevelStats(TestBase.DefaultMetadata.Show3.Id) || {});
        // Show2 and Show1_1 have no markers.
        const expectedTotal = show1.totalMarkers() + show3.totalMarkers();
        TestHelpers.verify(tvSection.totalMarkers() === expectedTotal,
            `Expected TV section total (${tvSection.totalMarkers()}) to equal sum of per-show totals (${expectedTotal}).`);
    }

    /**
     * nukeSection should remove all markers of the given type from the cache for the given section. */
    nukeSectionRemovesAllMatchingMarkers() {
        // Collect TV credits marker ids before the nuke.
        const creditsMarkerIds = [
            TestBase.DefaultMetadata.Show3.Season1.Episode2.Marker2.Id,
            TestBase.DefaultMetadata.Show3.Season1.Episode2.Marker3.Id,
        ];
        for (const id of creditsMarkerIds) {
            TestHelpers.verify(MarkerCache.markerExists(id),
                `Precondition failed: expected credits marker ${id} to be in cache.`);
        }

        const removed = MarkerCache.nukeSection(1, MarkerEnum.Credits);
        TestHelpers.verify(removed === creditsMarkerIds.length,
            `Expected nukeSection to report ${creditsMarkerIds.length} removed, found ${removed}.`);

        for (const id of creditsMarkerIds) {
            TestHelpers.verify(!MarkerCache.markerExists(id),
                `Expected credits marker ${id} to be removed from cache after nukeSection.`);
        }

        // Intro markers in the same section should still be present.
        const introId = TestBase.DefaultMetadata.Show3.Season1.Episode1.Marker1.Id;
        TestHelpers.verify(MarkerCache.markerExists(introId),
            `Expected intro marker ${introId} to remain in cache after nukeSection(Credits).`);
    }

    /**
     * reinitialize() should rebuild the cache from the database state. After we directly delete a marker
     * from the test db (bypassing the cache), reinitialize() should drop it from the cache. */
    reinitializeRebuildsFromDatabase() {
        const markerId = TestBase.DefaultMetadata.Show3.Season1.Episode1.Marker1.Id;
        TestHelpers.verify(MarkerCache.markerExists(markerId),
            `Precondition failed: expected ${markerId} in cache.`);

        // Bypass the cache - delete the marker directly from the db.
        this.testDb.run(`DELETE FROM taggings WHERE id=?;`, [markerId]);

        // Cache is now stale - reinitialize and verify it picks up the change.
        MarkerCache.reinitialize();

        TestHelpers.verify(!MarkerCache.markerExists(markerId),
            `Expected ${markerId} to be absent after reinitialize() following a direct db delete.`);
    }
}
