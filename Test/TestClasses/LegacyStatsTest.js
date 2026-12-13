import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { readFileSync, rmSync } from 'fs';
import { join } from 'path';


import { BulkMarkerResolveType, MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import { DatabaseImportExport } from '../../Server/ImportExport.js';
import LegacyMarkerBreakdown from '../../Server/LegacyMarkerBreakdown.js';
import { MarkerCache } from '../../Server/MarkerCacheManager.js';
import { PlexQueries } from '../../Server/PlexQueryManager.js';
import SqliteDatabase from '../../Server/SqliteDatabase.js';

/**
 * Tests section-wide marker stats when extended marker stats are disabled.
 */
class LegacyStatsTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.sectionStatsTest,
            this.lastItemHasUniqueBucketTest,
            this.unsupportedRowsTest,
            this.onlyUnsupportedRowsTest,
            this.emptySectionTest,
            this.bulkAddUpdatesStatsTest,
            this.restorePurgeUpdatesStatsTest,
            this.redeleteRejectedWithoutPurgeCacheTest,
            this.addDeleteCreditsUpdatesStatsTest,
            this.editTypeUpdatesStatsTest,
            this.resolvedAddAndEditUpdateStatsTest,
            this.importUpdatesStatsTest,
            this.partialImportUpdatesStatsTest,
        ];
    }

    className() { return 'LegacyStatsTest'; }

    setupConfig() { this.createConfig({ features : { extendedMarkerStats : false } }); }

    /**
     * Items without any tags should be counted, just like they are with extended stats. */
    async sectionStatsTest() {
        await this.#verifyStats(1, { 0 : 5, 1 : 3, 8193 : 1 }, 'TV library section stats');
        await this.#verifyStats(2, { 0 : 1, 1 : 1, 16785409 : 1 }, 'Movie library section stats');
    }

    /**
     * The last item in a section should be counted when no other item has the same markers. */
    async lastItemHasUniqueBucketTest() {
        await this.addMarker(TestBase.DefaultMetadata.Movie3.Id, 300000, 310000);
        await this.#verifyStats(2, { 0 : 1, 2 : 1, 16785409 : 1 }, 'Movie library section stats');
    }

    /**
     * Rows that aren't supported markers shouldn't affect an item's marker count, or whether it's counted at all. */
    async unsupportedRowsTest() {
        const movies = TestBase.DefaultMetadata;
        this.testDb.run('DELETE FROM taggings;');

        // First item only has a non-marker tag. Second item has a real marker between unsupported rows.
        // Last item only has an unsupported marker type.
        this.#addTag(movies.Movie1.Id, 2, '');
        this.#addTag(movies.Movie2.Id, 2, '');
        this.#addTag(movies.Movie2.Id, 1, 'credits');
        this.#addTag(movies.Movie2.Id, 1, '');
        this.#addTag(movies.Movie3.Id, 1, 'unsupported');
        await this.#verifyStats(2, { 0 : 2, 4096 : 1 }, 'Movie library section stats');
    }

    /**
     * Every item should be counted when none of them have any supported markers. */
    async onlyUnsupportedRowsTest() {
        const movies = TestBase.DefaultMetadata;
        this.testDb.run('DELETE FROM taggings;');
        for (const id of [movies.Movie1.Id, movies.Movie2.Id, movies.Movie3.Id]) {
            this.#addTag(id, 1, '');
        }

        await this.#verifyStats(2, { 0 : 3 }, 'Movie library section stats');
        await this.#verifyStats(1, { 0 : 9 }, 'TV library section stats');
    }

    /**
     * Nothing should be counted for a section that doesn't have any items. */
    async emptySectionTest() {
        this.testDb.run('UPDATE metadata_items SET library_section_id=99 WHERE library_section_id=2;');
        try {
            await this.#verifyStats(2, {}, 'Empty section stats');
        } finally {
            this.testDb.run('UPDATE metadata_items SET library_section_id=2 WHERE library_section_id=99;');
        }
    }

    /**
     * Bulk adding to items that don't have any markers should update the cached stats. */
    async bulkAddUpdatesStatsTest() {
        await this.#verifyStats(1, { 0 : 5, 1 : 3, 8193 : 1 }, 'Stats before bulk add');
        const result = await this.send(PostCommands.BulkAdd, {
            id : TestBase.DefaultMetadata.Show1.Season1.Id,
            start : 100000,
            end : 110000,
            type : 'intro',
            resolveType : BulkMarkerResolveType.Fail,
            ignored : '' });
        TestHelpers.verify(result.applied, 'Expected bulk add to be applied.');

        // Two episodes without any markers, and one with an existing intro.
        const expected = { 0 : 3, 1 : 4, 2 : 1, 8193 : 1 };
        await this.#verifyStats(1, expected, 'Cached stats after bulk add');
        LegacyMarkerBreakdown.Clear();
        await this.#verifyStats(1, expected, 'Recalculated stats after bulk add');
    }

    /**
     * Restoring a purged marker should update the cached stats. */
    async restorePurgeUpdatesStatsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = await this.addMarker(episode.Id, 100000, 110000);
        this.testDb.run(`DELETE FROM taggings WHERE id=${marker.id};`);
        await this.send(PostCommands.ServerReload);

        const before = await this.send(PostCommands.GetStats, { id : 1 });
        const result = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [marker.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });
        TestHelpers.verify(result.newMarkers[episode.Id]?.length === 1, 'Expected purged marker to be restored.');
        await this.#verifyCachedStatsChanged(1, before);
    }

    /**
     * Without extended marker stats there's no purge cache to say which markers Plex added back,
     * so re-deleting shouldn't delete anything or change the cached stats. */
    async redeleteRejectedWithoutPurgeCacheTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const original = await this.addMarker(episode.Id, 100000, 110000);
        await this.send(PostCommands.DeleteMarker, { id : original.id });
        const readded = await this.addMarker(episode.Id, 100000, 110000);

        const before = await this.send(PostCommands.GetStats, { id : 1 });
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.RestorePurges, {
                restoreInfo : JSON.stringify({ restoreIds : [], redeleteIds : [{ oldId : original.id, newId : readded.id }] }),
                sectionId : 1,
                resolveType : MarkerConflictResolution.Overwrite,
            }, true /*raw*/);
            await TestHelpers.verifyBadRequest(response, 'redelete without a purge cache');
        }

        TestHelpers.verify(this.testDb.get('SELECT id FROM taggings WHERE id=?;', [readded.id]),
            `Expected marker ${readded.id} to still exist.`);
        const after = await this.send(PostCommands.GetStats, { id : 1 });
        TestHelpers.verify(JSON.stringify(after) === JSON.stringify(before),
            `Expected stats to stay ${JSON.stringify(before)}, found ${JSON.stringify(after)}.`);
    }

    /**
     * Adding and deleting a non-intro marker should update the cached stats. */
    async addDeleteCreditsUpdatesStatsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        let before = await this.send(PostCommands.GetStats, { id : 1 });
        const marker = await this.addMarker(episode.Id, 100000, 110000, 'credits');
        before = await this.#verifyCachedStatsChanged(1, before);
        await this.send(PostCommands.DeleteMarker, { id : marker.id });
        await this.#verifyCachedStatsChanged(1, before);
    }

    /**
     * Changing a marker's type should update the cached stats. */
    async editTypeUpdatesStatsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = await this.addMarker(episode.Id, 100000, 110000);
        const before = await this.send(PostCommands.GetStats, { id : 1 });
        await this.send(PostCommands.EditMarker, { id : marker.id, type : 'credits', start : 100000, end : 110000, final : 0 });
        await this.#verifyCachedStatsChanged(1, before);
    }

    /**
     * Adding/editing a marker that merges or overwrites other markers should update the cached stats. */
    async resolvedAddAndEditUpdateStatsTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;
        let before = await this.send(PostCommands.GetStats, { id : 1 });
        await this.send(PostCommands.EditMarker, {
            id : episode.Marker1.Id, type : 'intro', start : 15000, end : 305000, final : 0, resolveType : BulkMarkerResolveType.Merge });
        before = await this.#verifyCachedStatsChanged(1, before);
        await this.send(PostCommands.AddMarker, {
            metadataId : episode.Id, type : 'intro', start : 350000, end : 365000, final : 0,
            resolveType : BulkMarkerResolveType.Overwrite });
        await this.#verifyCachedStatsChanged(1, before);
    }

    /**
     * Importing markers should update the cached stats. */
    async importUpdatesStatsTest() {
        const before = await this.send(PostCommands.GetStats, { id : 1 });
        // DefaultMetadata.Show1.Season2.Episode1
        const stats = await this.#importMarkers([['intro', 0, 10000, '6']], 1 /*sectionId*/);
        TestHelpers.verify(stats.added === 1, `Expected 1 marker to be imported, found ${stats.added}.`);
        await this.#verifyCachedStatsChanged(1, before);
    }

    /**
     * If a server-wide import fails partway through, the cached stats of libraries that were already imported should
     * still be updated. */
    async partialImportUpdatesStatsTest() {
        const before = await this.send(PostCommands.GetStats, { id : 1 });

        // Let the first library succeed, but fail the second.
        const { bulkRestore } = PlexQueries;
        let restoreCount = 0;
        PlexQueries.bulkRestore = (...args) => {
            if (restoreCount++ > 0) {
                throw new Error('Simulated SQLITE_BUSY');
            }

            return bulkRestore.apply(PlexQueries, args);
        };

        try {
            // DefaultMetadata.Show1.Season2.Episode1 (section 1) and DefaultMetadata.Movie1 (section 2)
            await this.#importMarkers([['intro', 0, 10000, '6'], ['intro', 0, 10000, '00']], -1 /*sectionId*/);
            TestHelpers.verify(false, 'Expected the server-wide import to fail.');
        } catch (err) {
            TestHelpers.verify(/partially applied/i.test(err.message), `Expected a partial import error, found "${err.message}".`);
        } finally {
            PlexQueries.bulkRestore = bulkRestore; // eslint-disable-line require-atomic-updates
        }

        TestHelpers.verify(restoreCount === 2, `Expected two libraries to be restored, found ${restoreCount}.`);
        await this.#verifyCachedStatsChanged(1, before);
    }

    /**
     * Import the given markers into the given section.
     * @param {[string, number, number, string][]} markers The type, start, end, and guid of each marker to import.
     * @param {number} sectionId */
    async #importMarkers(markers, sectionId) {
        const dbPath = join(TestBase.root, 'legacyStatsImport.db');
        const db = SqliteDatabase.OpenDatabase(dbPath, true /*allowCreate*/);
        try {
            db.exec(`CREATE TABLE markers (id INTEGER PRIMARY KEY AUTOINCREMENT, marker_type TEXT NOT NULL,
                start INTEGER NOT NULL, end INTEGER NOT NULL, modified_at INTEGER DEFAULT NULL, created_at INTEGER NOT NULL,
                extra TEXT NOT NULL, guid TEXT NOT NULL);
                CREATE TABLE schema_version (version INTEGER);
                INSERT INTO schema_version (version) VALUES (1);`);
            for (const [type, start, end, guid] of markers) {
                db.run('INSERT INTO markers (marker_type, start, end, created_at, extra, guid) VALUES (?, ?, ?, 1000, \'\', ?);',
                    [type, start, end, guid]);
            }
        } finally {
            db.close();
        }

        try {
            const data = readFileSync(dbPath).toString('binary');
            return await DatabaseImportExport.importDatabase(
                { filename : 'import.db', data : data }, sectionId, MarkerConflictResolution.Overwrite);
        } finally {
            rmSync(dbPath);
        }
    }

    /**
     * Verify that cached stats changed from the given stats, and match freshly calculated stats.
     * @param {number} sectionId
     * @param {{[key: number]: number}} before The stats before the change.
     * @returns {Promise<{[key: number]: number}>} The recalculated stats. */
    async #verifyCachedStatsChanged(sectionId, before) {
        const cached = await this.send(PostCommands.GetStats, { id : sectionId });
        LegacyMarkerBreakdown.Clear();
        const expected = await this.send(PostCommands.GetStats, { id : sectionId });
        TestHelpers.verify(JSON.stringify(expected) !== JSON.stringify(before),
            `Expected stats to change, found ${JSON.stringify(expected)} both times.`);
        TestHelpers.verify(JSON.stringify(cached) === JSON.stringify(expected),
            `Expected cached stats ${JSON.stringify(cached)} to match recalculated stats ${JSON.stringify(expected)}.`);
        return expected;
    }

    /**
     * Add a row to the taggings table.
     * @param {number} metadataId
     * @param {number} tagId 1 for markers, anything else for other tags (genres, directors, etc.)
     * @param {string} text The marker type */
    #addTag(metadataId, tagId, text) {
        this.testDb.run('INSERT INTO taggings (metadata_item_id, tag_id, `index`, text) VALUES (?, ?, 0, ?);', [metadataId, tagId, text]);
    }

    /**
     * Verify that get_stats returns the expected buckets.
     * @param {number} sectionId
     * @param {{[key: number]: number}} expected
     * @param {string} description */
    async #verifyStats(sectionId, expected, description) {
        TestHelpers.verify(!MarkerCache, 'Expected no marker cache with extended stats disabled.');
        const actual = await this.send(PostCommands.GetStats, { id : sectionId });
        TestHelpers.verify(JSON.stringify(actual) === JSON.stringify(expected),
            `${description}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}.`);
    }
}

export default LegacyStatsTest;
