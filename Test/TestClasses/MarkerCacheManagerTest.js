import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

import { BulkMarkerResolveType, MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { MarkerCache, MarkerCacheManager } from '../../Server/MarkerCacheManager.js';
import { ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { MarkerBackupManager } from '../../Server/MarkerBackupManager.js';
import MarkerBreakdown from '../../Shared/MarkerBreakdown.js';
import { MarkerEnum } from '../../Shared/MarkerType.js';
import { PlexQueries } from '../../Server/PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { ServerConfigState } from '../../Shared/ServerConfig.js';

import { readFileSync } from 'fs';

/** @typedef {!import('../../Shared/PlexTypes').MarkerAction} MarkerAction */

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
            this.editMarkerUpdatesCachedMarker,
            this.shiftMarkersUpdatesCachedMarkers,
            this.bulkAddMergeUpdatesCachedMarkers,
            this.restoreMergeUpdatesCachedMarkers,
            this.getTopLevelStatsReturnsBreakdownForShow,
            this.getTopLevelStatsReturnsBreakdownForMovie,
            this.getTopLevelStatsReturnsFalseForUnknownId,
            this.getSectionOverviewMatchesAggregateStats,
            this.newItemsAreCountedAfterReadingStats,
            this.untrackedItemsAreCountedInBreakdown,
            this.newMovieSectionStatsTest,
            this.newTVSectionStatsTest,
            this.sectionOnlySyncedAfterChangesTest,
            this.markersChangedByPlexAreFoundTest,
            this.nukeSectionRemovesAllMatchingMarkers,
            this.reinitializeRebuildsFromDatabase,
            this.cacheBuildFailureFallsBack,
            this.purgeBuildFailureFallsBack,
            this.extendedStatsCanBeDisabledAfterFallback,
            this.failedCreateKeepsExistingCache,
            this.failedReloadFallsBack,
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

    /** Reset the config file, as some tests modify it. The server rereads it when resuming for the next test. */
    testMethodTeardown() {
        this.setupConfig();

        // Default markers are restored between tests, but items added by newItemsAreCountedAfterReadingStats aren't removed.
        this.testDb.exec(`
            DELETE FROM media_items WHERE metadata_item_id >= 300;
            DELETE FROM metadata_items WHERE id >= 300;`);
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
     * Editing a marker's type and timings should be reflected in the cache, not just the database. */
    async editMarkerUpdatesCachedMarker() {
        const show = TestBase.DefaultMetadata.Show1;
        const marker = show.Season1.Episode2.Marker1;
        const before = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getTopLevelStats(show.Id));

        await this.editMarker(marker.Id, marker.Start + 1000, marker.End + 1000, 'credits', false);

        const after = new MarkerBreakdown().initFromRawBreakdown(MarkerCache.getTopLevelStats(show.Id));
        TestHelpers.verify(after.totalIntros() === before.totalIntros() - 1 && after.totalCredits() === before.totalCredits() + 1,
            `Expected an intro to become a credits marker in Show1's stats, ` +
            `went from ${JSON.stringify(before.data())} to ${JSON.stringify(after.data())}.`);
        this.#verifyCacheMatchesDatabase(show, 'editing a marker');
    }

    /**
     * Shifting markers should update their cached timings. */
    async shiftMarkersUpdatesCachedMarkers() {
        const show = TestBase.DefaultMetadata.Show3;
        await this.send(PostCommands.ShiftMarkers, {
            id : show.Season1.Episode2.Id,
            startShift : 1000,
            endShift : 1000,
            applyTo : MarkerEnum.All,
            force : 1,
        });

        this.#verifyCacheMatchesDatabase(show, 'shifting markers');
    }

    /**
     * Bulk adding markers that are merged into existing markers should update the existing markers' cached timings. */
    async bulkAddMergeUpdatesCachedMarkers() {
        const show = TestBase.DefaultMetadata.Show3;
        await this.send(PostCommands.BulkAdd, {
            id : show.Season1.Id,
            start : 10000,
            end : 20000,
            type : 'intro',
            resolveType : BulkMarkerResolveType.Merge,
            ignored : '',
        });

        this.#verifyCacheMatchesDatabase(show, 'bulk adding with merge');
    }

    /**
     * Restoring a purged credits marker that's merged into an existing intro marker turns the intro marker into a
     * credits marker, which should be reflected in the cache. */
    async restoreMergeUpdatesCachedMarkers() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        const purged = await this.addMarker(episodeId, 10000, 30000, 'credits');
        this.testDb.run(`DELETE FROM taggings WHERE id=?;`, [purged.id]);
        await this.send(PostCommands.ServerReload);
        const existing = await this.addMarker(episodeId, 25000, 50000, 'intro');

        const result = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purged.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Merge,
        });

        const modified = result.modifiedMarkers[episodeId]?.find(m => m.id === existing.id);
        TestHelpers.verify(modified?.markerType === 'credits',
            `Expected existing marker ${existing.id} to be merged into a credits marker, found ${JSON.stringify(result)}.`);
        this.#verifyCacheMatchesDatabase(show, 'restoring a purged marker with merge');
    }

    /**
     * Verify that the cached stats and marker timings for the given show match what we'd get by rebuilding
     * the cache from the database.
     * @param {object} show The show, from TestBase.DefaultMetadata
     * @param {string} step */
    #verifyCacheMatchesDatabase(show, step) {
        /** @type {MarkerAction[]} */
        const items = [];
        for (const [seasonKey, season] of Object.entries(show)) {
            if (!seasonKey.startsWith('Season')) continue;
            for (const [episodeKey, episode] of Object.entries(season)) {
                if (!episodeKey.startsWith('Episode')) continue;
                items.push({ parent_id : episode.Id, season_id : season.Id, show_id : show.Id, section_id : 1 });
            }
        }

        const snapshot = () => JSON.stringify({
            stats : MarkerCache.getTreeStats(show.Id),
            timings : MarkerCache.existingMarkerMapFromDeletes(items),
        });

        const cached = snapshot();
        MarkerCache.reinitialize();
        const rebuilt = snapshot();
        TestHelpers.verify(cached === rebuilt,
            `Expected the marker cache to match the database after ${step}.\nCached:  ${cached}\nRebuilt: ${rebuilt}`);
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
     * If every item in a show/section has markers, reading its stats removes the empty "0 markers" bucket.
     * New episodes found after that should still be counted. */
    async newItemsAreCountedAfterReadingStats() {
        // Show3 is the only one where every episode already has a marker.
        const { Show1, Show1_1, Show2, Show3 } = TestBase.DefaultMetadata;
        const showId = Show3.Id;
        const season1Id = Show3.Season1.Id;
        const episodesWithoutMarkers = [
            Show1.Season1.Episode1, Show1.Season1.Episode3, Show1.Season2.Episode1, Show2.Season1.Episode1, Show1_1.Season1.Episode1];
        for (const episode of episodesWithoutMarkers) {
            await this.addMarker(episode.Id, 1000, 5000);
        }

        const verifyStats = (name, data, items, withMarkers) => {
            const breakdown = new MarkerBreakdown().initFromRawBreakdown(data);
            TestHelpers.verify(breakdown.totalItems() === items && breakdown.itemsWithMarkers() === withMarkers,
                `Expected ${withMarkers} of ${items} items to have markers in ${name}, found ${JSON.stringify(data)}.`);
        };

        const verifyAll = (items, withMarkers) => {
            verifyStats('Show3', MarkerCache.getTopLevelStats(showId), items, withMarkers);
            verifyStats('TV section', MarkerCache.getSectionOverview(1), items + 6, withMarkers + 6);
        };

        verifyAll(3, 3);

        // A new season is found when getting its stats.
        this.testDb.run(`
            INSERT INTO metadata_items (id, library_section_id, metadata_type, parent_id, title, \`index\`, guid)
            VALUES (300, 1, 3, ${showId}, 'Season3', 3, '300'), (301, 1, 4, 300, 'Episode1', 1, '301');`);
        this.testDb.run(`INSERT INTO media_items (metadata_item_id, duration) VALUES (301, 600000);`);
        verifyStats('Season3', MarkerCache.getSeasonStats(showId, 300), 1, 0);
        verifyAll(4, 3);

        const marker = await this.addMarker(301, 1000, 5000);
        verifyAll(4, 4);
        await this.send(PostCommands.DeleteMarker, { id : marker.id });
        verifyAll(4, 3);
        await this.addMarker(301, 1000, 5000);
        verifyAll(4, 4);

        // A new episode in an existing season is found when adding a marker to it.
        this.testDb.run(`
            INSERT INTO metadata_items (id, library_section_id, metadata_type, parent_id, title, \`index\`, guid)
            VALUES (302, 1, 4, ${season1Id}, 'Episode3', 3, '302');`);
        this.testDb.run(`INSERT INTO media_items (metadata_item_id, duration) VALUES (302, 600000);`);
        await this.addMarker(302, 1000, 5000);
        verifyAll(5, 5);
        verifyStats('Season1', MarkerCache.getSeasonStats(showId, season1Id), 3, 3);
    }

    /**
     * The client's breakdowns don't include items that were added to Plex after it retrieved them from the server.
     * Adding/removing markers from those items shouldn't break the stats. */
    untrackedItemsAreCountedInBreakdown() {
        const verifyData = (breakdown, expected) => {
            const data = JSON.stringify(breakdown.data());
            TestHelpers.verify(data === JSON.stringify(expected),
                `Expected breakdown ${JSON.stringify(expected)}, found ${data}.`);
        };

        // Three items with one marker, then an unknown item goes from 0 markers to 1.
        const added = new MarkerBreakdown().initFromRawBreakdown({ 1 : 3 });
        added.delta(0, 1);
        verifyData(added, { 1 : 4 });

        // Same as above, but with an unknown item that goes from 2 markers to 1 marker.
        const removed = new MarkerBreakdown().initFromRawBreakdown({ 1 : 3 });
        removed.delta(2, -1);
        verifyData(removed, { 1 : 4 });

        // Known items should move between buckets.
        added.delta(1, -1);
        verifyData(added, { 0 : 1, 1 : 3 });
        added.delta(0, 1);
        verifyData(added, { 1 : 4 });
    }

    /**
     * Stats for movie libraries created after the server started, and for movies moved between libraries,
     * should be correct without restarting. */
    async newMovieSectionStatsTest() {
        const sectionId = 4;
        const movieId = TestBase.DefaultMetadata.Movie2.Id; // 4 markers
        const before = await this.#getStats(2);
        await this.#withNewSection(sectionId, 1 /*sectionType*/, async () => {
            // A new movie with a marker added by Plex, and an existing movie that moved to the new library.
            this.testDb.exec(`
                INSERT INTO metadata_items (id, library_section_id, metadata_type, title, \`index\`, guid)
                VALUES (300, ${sectionId}, 1, 'Movie4', 1, '300');
                INSERT INTO media_items (metadata_item_id, duration) VALUES (300, 600000);
                INSERT INTO taggings (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at)
                VALUES (300, 1, 0, 'intro', 1000, 5000, (strftime('%s','now')));`);
            this.testDb.run('UPDATE metadata_items SET library_section_id=? WHERE id=?;', [sectionId, movieId]);
            try {
                this.#verifyStats('new section', await this.#getStats(sectionId), 2, 5);
                this.#verifyStats('old section', await this.#getStats(2), before.totalItems() - 1, before.totalMarkers() - 4);

                /** @type {{ metadataId: number, rawMarkerBreakdown: object }[]} */
                const movies = await this.send(PostCommands.GetLibrary, { id : sectionId });
                for (const [id, markers] of [[300, 1], [movieId, 4]]) {
                    const movie = movies.find(m => m.metadataId === id);
                    this.#verifyStats(`movie ${id}`, movie?.rawMarkerBreakdown, 1, markers);
                }

                TestHelpers.verify(MarkerCache.baseItemInSection(300, sectionId) && MarkerCache.baseItemInSection(movieId, sectionId),
                    `Expected movies 300 and ${movieId} to be cached in section ${sectionId}.`);

                /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
                const data = await this.send(PostCommands.Nuke, { sectionId : sectionId, deleteType : MarkerEnum.All });
                TestHelpers.verify(data.deleted === 5 && data.cacheDeleted === 5,
                    `Expected 5 markers to be deleted from Plex and the cache, found ${JSON.stringify(data)}.`);
                this.#verifyStats('new section', await this.#getStats(sectionId), 2, 0);
            } finally {
                this.testDb.run('UPDATE metadata_items SET library_section_id=2 WHERE id=?;', [movieId]);
                this.testDb.run('DELETE FROM taggings WHERE metadata_item_id=300;');
            }
        });
    }

    /**
     * Stats for TV libraries created after the server started, and for shows moved between libraries,
     * should be correct without restarting. */
    async newTVSectionStatsTest() {
        const sectionId = 4;
        const show = TestBase.DefaultMetadata.Show3; // 3 episodes, 5 markers
        const showItems = [
            show.Id, show.Season1.Id, show.Season1.Episode1.Id, show.Season1.Episode2.Id, show.Season2.Id, show.Season2.Episode1.Id];
        const before = await this.#getStats(1);
        await this.#withNewSection(sectionId, 2 /*sectionType*/, async () => {
            this.testDb.run(`UPDATE metadata_items SET library_section_id=? WHERE id IN (${showItems.join(',')});`, [sectionId]);
            try {
                // Stats of the old library should be correct before the new library is used.
                this.#verifyStats('old section', await this.#getStats(1), before.totalItems() - 3, before.totalMarkers() - 5);
                this.#verifyStats('new section', await this.#getStats(sectionId), 3, 5);

                /** @type {{ metadataId: number, rawMarkerBreakdown: object }[]} */
                const shows = await this.send(PostCommands.GetLibrary, { id : sectionId });
                TestHelpers.verify(shows.length === 1, `Expected 1 show in section ${sectionId}, found ${shows.length}.`);
                this.#verifyStats('Show3', shows[0].rawMarkerBreakdown, 3, 5);
                this.#verifyStats('Show3 Season2', MarkerCache.getSeasonStats(show.Id, show.Season2.Id), 1, 1);

                // Markers added after the move should be added to the show in its new library.
                await this.addMarker(show.Season2.Episode1.Id, 50000, 60000);
                this.#verifyStats('new section', await this.#getStats(sectionId), 3, 6);
                this.#verifyStats('old section', await this.#getStats(1), before.totalItems() - 3, before.totalMarkers() - 5);

                // Moving the show back should also be found.
                this.testDb.run(`UPDATE metadata_items SET library_section_id=1 WHERE id IN (${showItems.join(',')});`);
                this.#verifyStats('old section', await this.#getStats(1), before.totalItems(), before.totalMarkers() + 1);
                this.#verifyStats('new section', await this.#getStats(sectionId), 0, 0);
            } finally {
                this.testDb.run(`UPDATE metadata_items SET library_section_id=1 WHERE id IN (${showItems.join(',')});`);
            }
        });
    }

    /**
     * Libraries should only be read in full again when opening them or getting their stats if something might have
     * changed since the last time we did it, but changes made by Plex should still be found. */
    async sectionOnlySyncedAfterChangesTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        let expectedSyncs = MarkerCache.fullSyncCount();
        const verifySyncs = (added, step) => {
            expectedSyncs += added;
            const syncs = MarkerCache.fullSyncCount();
            TestHelpers.verify(syncs === expectedSyncs, `Expected ${expectedSyncs} full syncs ${step}, found ${syncs}.`);
        };

        // Nothing changed since the cache was built.
        const before = await this.#getStats(1);
        await this.send(PostCommands.GetLibrary, { id : 1 });
        await this.send(PostCommands.GetLibrary, { id : 1 });
        await this.#getStats(1);
        verifySyncs(0, 'without any changes');

        // Our own changes don't require a sync.
        const marker = await this.addMarker(episodeId, 1000, 5000);
        await this.editMarker(marker.id, 2000, 6000);
        this.#verifyStats('section after adding a marker', await this.#getStats(1), before.totalItems(), before.totalMarkers() + 1);
        await this.send(PostCommands.DeleteMarker, { id : marker.id });
        this.#verifyStats('section after deleting a marker', await this.#getStats(1), before.totalItems(), before.totalMarkers());
        await this.send(PostCommands.GetLibrary, { id : 1 });
        verifySyncs(0, 'after changing markers ourselves');

        // Markers added by Plex should be found, even if we added a marker after it.
        this.testDb.run(`
            INSERT INTO taggings (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at)
            VALUES (?, 1, 0, 'intro', 10000, 20000, (strftime('%s','now')));`, [episodeId]);
        await this.addMarker(episodeId, 30000, 40000);
        const markers = before.totalMarkers() + 2;
        this.#verifyStats('section after Plex added a marker', await this.#getStats(1), before.totalItems(), markers);
        verifySyncs(1, 'after Plex added a marker');

        // New and deleted episodes should be found, and deleted episodes shouldn't be looked for again.
        this.testDb.exec(`
            INSERT INTO metadata_items (id, library_section_id, metadata_type, parent_id, title, \`index\`, guid)
            VALUES (300, 1, 4, ${show.Season1.Id}, 'Episode4', 4, '300');
            INSERT INTO media_items (metadata_item_id, duration) VALUES (300, 600000);
            INSERT INTO taggings (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at)
            VALUES (300, 1, 0, 'intro', 1000, 5000, (strftime('%s','now')));`);
        this.#verifyStats('section after adding an episode', await this.#getStats(1), before.totalItems() + 1, markers + 1);
        verifySyncs(1, 'after adding an episode');
        const { id : newMarkerId } = this.testDb.get('SELECT id FROM taggings WHERE metadata_item_id=300;');
        this.testDb.exec('DELETE FROM taggings WHERE metadata_item_id=300; DELETE FROM metadata_items WHERE id=300;');
        this.#verifyStats('section after deleting an episode', await this.#getStats(1), before.totalItems(), markers);
        verifySyncs(1, 'after deleting an episode');
        TestHelpers.verify(!MarkerCache.baseItemExists(300) && !MarkerCache.markerExists(newMarkerId),
            `Expected deleted episode 300 and its marker ${newMarkerId} to be removed from the cache.`);
        await this.send(PostCommands.GetLibrary, { id : 1 });
        verifySyncs(0, 'after a deleted episode was removed');

        // Episodes moved to a different season are found if Plex marks them as changed.
        const moved = show.Season1.Episode3.Id;
        this.testDb.run('UPDATE metadata_items SET parent_id=?, changed_at=(SELECT MAX(changed_at) + 1 FROM metadata_items) WHERE id=?;',
            [show.Season2.Id, moved]);
        try {
            await this.send(PostCommands.GetLibrary, { id : 1 });
            verifySyncs(1, 'after moving an episode');
            this.#verifyStats('Season2 after moving an episode', MarkerCache.getSeasonStats(show.Id, show.Season2.Id), 2, 0);
            this.#verifyStats('Season1 after moving an episode', MarkerCache.getSeasonStats(show.Id, show.Season1.Id), 2, 3);
        } finally {
            this.testDb.run('UPDATE metadata_items SET parent_id=? WHERE id=?;', [show.Season1.Id, moved]);
        }
    }

    /**
     * Markers Plex deletes or edits should be found the next time the library is used, even though that doesn't change
     * the newest marker id, and the library's change id should only be updated when something actually changed. */
    async markersChangedByPlexAreFoundTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;
        const before = await this.#getStats(1);
        let expectedSyncs = MarkerCache.fullSyncCount();
        let lastChange = MarkerCache.sectionChangeId(1);
        const moviesChange = MarkerCache.sectionChangeId(2);
        const verifyChanges = (syncs, changed, step) => {
            expectedSyncs += syncs;
            const actualSyncs = MarkerCache.fullSyncCount();
            TestHelpers.verify(actualSyncs === expectedSyncs, `Expected ${expectedSyncs} full syncs ${step}, found ${actualSyncs}.`);
            const changeId = MarkerCache.sectionChangeId(1);
            TestHelpers.verify((changeId !== lastChange) === changed,
                `Expected the TV library to ${changed ? '' : 'not '}be marked as changed ${step}.`);
            lastChange = changeId;
        };

        await this.send(PostCommands.GetLibrary, { id : 1 });
        await this.send(PostCommands.AllPurges, { sectionId : 1 });
        verifyChanges(0, false, 'without any changes');

        // Our own changes aren't changes made by someone else.
        const marker = await this.addMarker(TestBase.DefaultMetadata.Show1.Season1.Episode1.Id, 1000, 5000);
        await this.send(PostCommands.DeleteMarker, { id : marker.id });
        await this.#getStats(1);
        verifyChanges(0, false, 'after changing markers ourselves');

        // Neither of these changes the newest marker id.
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [episode.Marker1.Id]);
        this.testDb.run('UPDATE taggings SET time_offset=?, end_time_offset=? WHERE id=?;', [301000, 346000, episode.Marker2.Id]);
        this.#verifyStats('section after Plex deleted a marker', await this.#getStats(1), before.totalItems(), before.totalMarkers() - 1);
        verifyChanges(1, true, 'after Plex deleted and edited markers');
        TestHelpers.verify(!MarkerCache.markerExists(episode.Marker1.Id),
            `Expected marker ${episode.Marker1.Id} to be removed from the cache after Plex deleted it.`);
        const existing = MarkerCache.existingMarkerMapFromDeletes([{
            parent_id : episode.Id, season_id : TestBase.DefaultMetadata.Show3.Season1.Id, show_id : TestBase.DefaultMetadata.Show3.Id,
            section_id : 1 }]);
        const timings = existing[TestBase.DefaultMetadata.Show3.Id]?.[TestBase.DefaultMetadata.Show3.Season1.Id]?.[episode.Id];
        TestHelpers.verify(timings?.[301000]?.[346000] === episode.Marker2.Id && !timings?.[episode.Marker2.Start],
            `Expected the cache to have the timings Plex set for marker ${episode.Marker2.Id}, found ${JSON.stringify(timings)}.`);

        await this.send(PostCommands.GetLibrary, { id : 1 });
        await this.send(PostCommands.AllPurges, { sectionId : 1 });
        verifyChanges(0, false, 'after the changes were found');
        TestHelpers.verify(MarkerCache.sectionChangeId(2) === moviesChange, `Expected the movie library to not be marked as changed.`);
    }

    /**
     * Retrieve the marker stats for the given section.
     * @param {number} sectionId */
    async #getStats(sectionId) {
        return new MarkerBreakdown().initFromRawBreakdown(await this.send(PostCommands.GetStats, { id : sectionId }));
    }

    /**
     * Verify that the given breakdown has the expected number of items and markers.
     * @param {string} name
     * @param {MarkerBreakdown|object} breakdown
     * @param {number} items
     * @param {number} markers */
    #verifyStats(name, breakdown, items, markers) {
        if (!(breakdown instanceof MarkerBreakdown)) {
            breakdown = new MarkerBreakdown().initFromRawBreakdown(breakdown ?? {});
        }

        TestHelpers.verify(breakdown.totalItems() === items && breakdown.totalMarkers() === markers,
            `Expected ${items} items and ${markers} markers in ${name}, found ${JSON.stringify(breakdown.data())}.`);
    }

    /**
     * Create a new library section that the server doesn't know about, removing it once `callback` completes.
     * @param {number} sectionId
     * @param {number} sectionType
     * @param {() => Promise<void>} callback */
    async #withNewSection(sectionId, sectionType, callback) {
        this.testDb.run(`
            INSERT INTO library_sections (id, library_id, name,  section_type, uuid)
            VALUES                       (?,  ?,          'New', ?,            'b9f6cfe5-6a5d-4a5c-8f0c-3d0c6d3f6f4e');`,
        [sectionId, sectionId, sectionType]);
        try {
            await callback();
        } finally {
            this.testDb.run('DELETE FROM library_sections WHERE id=?;', [sectionId]);
        }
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

    /**
     * If the marker cache can't be built on startup, extended stats should only be disabled for the current run. */
    async cacheBuildFailureFallsBack() {
        await this.#restartWithFailure(MarkerCacheManager, 'Create');
        await this.#verifyFallback();
    }

    /**
     * If purges can't be found on startup, extended stats should only be disabled for the current run,
     * including when extended stats are enabled by default, and not explicitly set in the config file. */
    async purgeBuildFailureFallsBack() {
        this.createConfig({});
        await this.#restartWithFailure(MarkerBackupManager.prototype, 'buildAllPurges');
        await this.#verifyFallback();
    }

    /**
     * The user should still be able to permanently disable extended stats after failing to build the marker cache. */
    async extendedStatsCanBeDisabledAfterFallback() {
        await this.#restartWithFailure(MarkerCacheManager, 'Create');
        const config = await this.#getConfig();
        config.extendedMarkerStats.value = false;

        const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(result.config?.state === ServerConfigState.ReloadNeeded,
            `Expected disabling extended stats to require a reload, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(this.#extendedStatsInFile() === false,
            `Expected extendedMarkerStats=false in the config file, found ${this.#extendedStatsInFile()}.`);

        const newConfig = await this.#getConfig();
        TestHelpers.verify(newConfig.extendedMarkerStats.value === false && newConfig.extendedStatsUnavailable === false,
            `Expected extended stats to be disabled by the user, found ${JSON.stringify(newConfig.extendedMarkerStats)}, ` +
            `extendedStatsUnavailable=${newConfig.extendedStatsUnavailable}.`);
    }

    /**
     * A cache that fails partway through being built should never replace the existing cache. */
    failedCreateKeepsExistingCache() {
        const original = MarkerCache;
        let threw = false;
        try {
            using _expectWarn = new ExpectLog(ConsoleLog.Level.Warn);
            MarkerCacheManager.Create(this.#failingDatabase(), PlexQueries.markerTagId());
        } catch {
            threw = true;
        }

        TestHelpers.verify(threw, 'Expected MarkerCacheManager.Create to fail.');
        TestHelpers.verify(MarkerCache === original, 'Expected the existing marker cache to be kept after a failed build.');
        TestHelpers.verify(MarkerCache.markerExists(TestBase.DefaultMetadata.Movie2.Marker1.Id),
            'Expected the existing marker cache to still have all markers.');
    }

    /**
     * If the marker cache can't be rebuilt (e.g. after an import), extended stats should fall back to the legacy
     * cache instead of leaving a partially built cache in place, and the event shouldn't reject. */
    async failedReloadFallsBack() {
        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            await Promise.all([
                waitForServerEvent(ServerEvents.ReloadMarkerStats, true, this.#failingDatabase(), PlexQueries.markerTagId()),
                waitForServerEvent(ServerEvents.RebuildPurgedCache)]);
        } catch (err) {
            TestHelpers.verify(false, `Expected a failed marker cache rebuild to be handled, found "${err.message}".`);
        }

        await this.#verifyFallback();
    }

    /**
     * Return a database that fails after the marker cache retrieves all markers, but before it retrieves all media items. */
    #failingDatabase() {
        const database = PlexQueries.database();
        let allCalls = 0;
        return {
            get : (query, parameters) => database.get(query, parameters),
            all : (query, parameters) => {
                if (++allCalls > 1) {
                    throw new Error('Simulated SQLITE_BUSY');
                }

                return database.all(query, parameters);
            },
        };
    }

    /**
     * Reconnect to the database, throwing when `method` is called during initialization.
     * @param {object} target The class/prototype that owns `method`.
     * @param {string} method */
    async #restartWithFailure(target, method) {
        const original = target[method];
        target[method] = () => { throw new Error(`Test failure in ${method}`); };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            await this.suspend();
            await this.resume();
        } finally {
            target[method] = original; // eslint-disable-line require-atomic-updates
        }
    }

    /**
     * Verify that everything but extended stats still works after failing to build the marker cache during startup. */
    async #verifyFallback() {
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server to be running after fallback, found ${GetServerState()}.`);
        TestHelpers.verify(!MarkerCache, 'Expected no marker cache after fallback.');

        const config = await this.#getConfig();
        TestHelpers.verify(config.extendedStatsUnavailable === true,
            `Expected get_config to indicate that extended stats aren't available, found ${config.extendedStatsUnavailable}.`);
        TestHelpers.verify((config.extendedMarkerStats.value ?? config.extendedMarkerStats.defaultValue) === true,
            `Expected get_config to return the user's setting, found ${JSON.stringify(config.extendedMarkerStats)}.`);

        const stats = new MarkerBreakdown().initFromRawBreakdown(await this.send(PostCommands.GetStats, { id : 1 }));
        TestHelpers.verify(stats.totalMarkers() === 6, `Expected 6 markers in TV section, found ${stats.totalMarkers()}.`);

        // Adjusting other settings shouldn't change whether extended stats are enabled.
        const initialInFile = this.#extendedStatsInFile();
        config.autoOpen.value = !config.autoOpen.value;
        const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(result.success && result.config.state === ServerConfigState.Valid,
            `Expected set_config to succeed without a reload, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(result.config.extendedMarkerStats.unchanged,
            `Expected extendedMarkerStats to be unchanged, found ${JSON.stringify(result.config.extendedMarkerStats)}.`);
        TestHelpers.verify(this.#extendedStatsInFile() === initialInFile,
            `Expected extendedMarkerStats=${initialInFile} in the config file, found ${this.#extendedStatsInFile()}.`);

        // Extended stats should be available again after a successful restart.
        await this.suspend();
        await this.resume();
        TestHelpers.verify(MarkerCache, 'Expected marker cache to be available after restarting.');
        const newConfig = await this.#getConfig();
        TestHelpers.verify(newConfig.extendedStatsUnavailable === false,
            `Expected extended stats to be available after restarting, found ${newConfig.extendedStatsUnavailable}.`);
    }

    /** Retrieve the current config, verifying that the request succeeds. */
    async #getConfig() {
        const config = await this.send(PostCommands.GetConfig);
        TestHelpers.verify(config.extendedMarkerStats, `Expected get_config to succeed, found ${JSON.stringify(config)}.`);
        return config;
    }

    /** Return the raw extendedMarkerStats value from the config file. */
    #extendedStatsInFile() {
        return JSON.parse(readFileSync(TestBase.testConfig, { encoding : 'utf-8' })).features?.extendedMarkerStats;
    }
}
