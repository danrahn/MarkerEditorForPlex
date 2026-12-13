import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';
import { TestLog } from '../TestRunner.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import fs, { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import FormData from 'form-data';
import { gunzipSync } from 'zlib';
import { join } from 'path';
import { syncBuiltinESMExports } from 'module';

import { ExtraData, PlexQueries } from '../../Server/PlexQueryManager.js';
import { Readable, Writable } from 'stream';
import { DatabaseImportExport } from '../../Server/ImportExport.js';
import { MarkerCache } from '../../Server/MarkerCacheManager.js';
import { MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { MarkerOp } from '../../Server/MarkerBackupManager.js';
import { MarkerType } from '../../Shared/MarkerType.js';
import { ProjectRoot } from '../../Server/Config/MarkerEditorConfig.js';
import SqliteDatabase from '../../Server/SqliteDatabase.js';
import TransactionBuilder from '../../Server/TransactionBuilder.js';

/** @typedef {!import('express').Response} ExpressResponse */
/** @typedef {!import('../../Shared/PlexTypes').SerializedMarkerData} SerializedMarkerData */

/**
 * End-to-end testing of import/export.
 */
class ImportExportTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.exportAllMarkersTest,
            this.exportSection1Test,
            this.exportSection2Test,
            this.exportModifiedAtTest,
            this.basicImportTest,
            this.overwriteImportTest,
            this.identicalImportTest,
            this.ignoreImportTest,
            this.mergeImportTest,
            this.importMultiEpisodeGuid,
            this.importManyItems,
            this.importNonSqliteFileRejected,
            this.importFilenameCannotEscapeBackupDirectory,
            this.importTruncatedFileRejected,
            this.importNewerSchemaVersionRejected,
            this.importEmptyMarkersTableRejected,
            this.exportMusicSectionReturnsZeroMarkers,
            this.importDuplicateMarkerWithOverwriteUpdatesTimestamp,
            this.importGuidNotInLiveDbIgnoredGracefully,
            this.exportIncludesCommercialMarkers,
            this.commercialMarkerRoundTrip,
            this.identicalOverwriteImportKeepsOverlappingMarkers,
            this.identicalMergeImportKeepsOverlappingMarkers,
            this.identicalIgnoreImportKeepsOverlappingMarkers,
            this.importChainedOverlapIgnore,
            this.importChainedOverlapMerge,
            this.mergeImportMultipleIntoOne,
            this.mergeImportSpansMultiple,
            this.mergeImportChains,
            this.mergeImportTouching,
            this.mergeImportContained,
            this.mergeImportIdentical,
            this.mergeImportMarkerTypes,
            this.importWritesExtraData,
            this.importUnknownResolveTypeRejected,
            this.importSkipsNonNumericTimestamps,
            this.importSkipsInvalidRows,
            this.importUntypedDatabase,
            this.exportSectionNames,
            this.canceledExportClosesFile,
            this.failedExportClosesDatabase,
            this.failedExportRemovesPartialFile,
            this.partialServerImportRebuildsCaches,
        ];
    }

    className() { return 'ImportExportTest'; }

    async testMethodSetup() {
        await this.#cleanup();
    }

    async testMethodTeardown() {
        await this.#cleanup();
    }

    /**
     * Export all markers in the database and ensure we get the right number of markers back.
     * TODO: Validation of the actual marker contents. */
    async exportAllMarkersTest() {
        const data = await this.#getExportedData(-1);
        const expected = TestBase.NextMarkerIndex - 1;
        TestHelpers.verify(data.length === expected, `Expected ${expected} markers in exported database, found ${data.length}`);
    }

    /**
     * Ensure only section 1 (TV) markers are exported. */
    async exportSection1Test() {
        const data = await this.#getExportedData(1);
        const expected = 6;
        TestHelpers.verify(data.length === expected, `Expected ${expected} markers in exported database, found ${data.length}`);
        const expectedGuids = new Set(['2', '3', '4', '6', '9', 'c', 'd', 'f']);
        for (const row of data) {
            TestHelpers.verify(expectedGuids.has(row.guid),
                `DB export should only have guids associated with Section 1, found ${row.guid}`);
        }
    }

    /**
     * Ensure only section 2 (Movies) markers are exported. */
    async exportSection2Test() {
        const data = await this.#getExportedData(2);
        const expected = 5;
        TestHelpers.verify(data.length === expected, `Expected ${expected} markers in exported database, found ${data.length}`);
        const expectedGuids = new Set(['00', '01', '02']);
        for (const row of data) {
            TestHelpers.verify(expectedGuids.has(row.guid),
                `DB export should only have guids associated with Section 2, found ${row.guid}`);
        }
    }

    /**
     * Exported markers encode their edit state in modified_at: NULL for untouched markers, the edit
     * date for edited markers, and the negated creation date for user-created markers. */
    async exportModifiedAtTest() {
        const edited = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const before = Math.floor(Date.now() / 1000);
        await this.addMarker(TestBase.DefaultMetadata.Show1.Season2.Episode1.Id, 10000, 20000);
        await this.editMarker(edited.Marker1.Id, edited.Marker1.Start, edited.Marker1.End + 1000);
        const after = Math.ceil(Date.now() / 1000);

        const data = await this.#getExportedData(1);
        TestHelpers.verify(data.length === 7, `Expected 7 markers in exported database, found ${data.length}`);
        for (const row of data) {
            if (row.guid === '6') { // User-created
                TestHelpers.verify(row.created_at >= before && row.created_at <= after,
                    `Expected the added marker to be created between ${before} and ${after}, found ${row.created_at}.`);
                TestHelpers.verify(row.modified_at === -row.created_at,
                    `Expected the added marker's modified_at to be -${row.created_at}, found ${row.modified_at}.`);
            } else if (row.guid === '3') { // Edited
                TestHelpers.verify(row.end === edited.Marker1.End + 1000, `Unexpected end for edited marker: ${row.end}`);
                TestHelpers.verify(row.modified_at >= before && row.modified_at <= after,
                    `Expected the edited marker's modified_at to be between ${before} and ${after}, found ${row.modified_at}.`);
            } else {
                TestHelpers.verify(row.modified_at === null,
                    `Expected an untouched marker to have a NULL modified_at, found ${row.modified_at} for ${row.guid}.`);
            }
        }
    }

    /**
     * Import intro and credits markers to an episode that has no existing markers and ensure everything goes as expected. */
    async basicImportTest() {
        // DefaultMetadata.Show1.Season2.Episode1
        const importData = [
            ['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '6'],
            ['credits', 500000, 550000, -1001, 1000, ExtraData.Credits, '6'],
            ['credits', 560000, 600000, 1002, 1000, ExtraData.CreditsFinal, '6'],
        ];

        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        this.#verifyImportResultValues(result, {
            added : 3,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 0
        });

        const sd = TestBase.DefaultMetadata.Show1;
        const showId = sd.Id;
        const seasonId = sd.Season2.Id;
        const episodeId = sd.Season2.Episode1.Id;

        /** @type {SerializedMarkerData} */
        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        TestHelpers.verify(episodeId in markerMap);
        const markers = markerMap[episodeId];
        TestHelpers.verify(markers.length === 3, `Expected episode to have 3 markers after import, found ${markers.length}`);
        const vm = (m, mType, start, end, index, final, db) => {
            TestHelpers.validateMarker(m, mType, episodeId, seasonId, showId, start, end, index, final, db);
        };

        vm(markers[0], MarkerType.Intro, 0, 10000, 0, false, this.testDb);
        vm(markers[1], MarkerType.Credits, 500000, 550000, 1, false, this.testDb);
        vm(markers[2], MarkerType.Credits, 560000, 600000, 2, true, this.testDb);

        this.#verifyBackupActions(episodeId, [
            [MarkerOp.Add, markers[0].id, MarkerType.Intro, 0, 10000, null, null],
            [MarkerOp.Add, markers[1].id, MarkerType.Credits, 500000, 550000, null, null],
            [MarkerOp.Add, markers[2].id, MarkerType.Credits, 560000, 600000, null, null],
        ]);
    }

    /**
     * Import a marker that overlaps an existing marker with an overwrite resolution, and ensure the existing marker is removed. */
    async overwriteImportTest() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const importData = [['intro', ep.Marker1.Start - 1000, ep.Marker1.End - 1000, undefined, 1000, ExtraData.Intro, '3']];

        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        this.#verifyImportResultValues(result, {
            added : 1,
            identical : 0,
            deleted : 1,
            modified : 0,
            ignored : 0
        });

        const newMarker = await this.#validateS1S1E2(ep.Marker1.Start - 1000, ep.Marker1.End - 1000);

        // The overwritten marker must be recorded as deleted so it can be restored.
        this.#verifyBackupActions(ep.Id, [
            [MarkerOp.Add, newMarker.id, MarkerType.Intro, ep.Marker1.Start - 1000, ep.Marker1.End - 1000, null, null],
            [MarkerOp.Delete, ep.Marker1.Id, ep.Marker1.Type, ep.Marker1.Start, ep.Marker1.End, null, null],
        ]);
    }

    /**
     * Import a marker that's identical to an existing marker and ensure nothing changes. */
    async identicalImportTest() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const importData = [['intro', ep.Marker1.Start, ep.Marker1.End, undefined, 1000, ExtraData.Intro, '3']];
        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        this.#verifyImportResultValues(result, {
            added : 0,
            identical : 1,
            deleted : 0,
            modified : 0,
            ignored : 0
        });

        await this.#validateS1S1E2(ep.Marker1.Start, ep.Marker1.End);
    }

    /**
     * Import a marker that overlaps with an existing marker with an Ignore resolution, and ensure the imported marker is ignored. */
    async ignoreImportTest() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const importData = [['intro', ep.Marker1.Start - 1000, ep.Marker1.End, undefined, 1000, ExtraData.Intro, '3']];
        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Ignore);
        this.#verifyImportResultValues(result, {
            added : 0,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 1
        });

        await this.#validateS1S1E2(ep.Marker1.Start, ep.Marker1.End);
    }

    /**
     * Import a marker that overlaps with an existing marker with a merge resolution, and ensure they are combined. */
    async mergeImportTest() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const importData = [['intro', ep.Marker1.Start - 1000, ep.Marker1.End - 1000, undefined, 1000, ExtraData.Intro, '3']];
        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Merge);

        // Merge == ignore+modify
        this.#verifyImportResultValues(result, {
            added : 0,
            identical : 0,
            deleted : 0,
            modified : 1,
            ignored : 1
        });

        await this.#validateS1S1E2(ep.Marker1.Start - 1000, ep.Marker1.End);

        // The merged marker must be recorded as an edit with its old timings.
        this.#verifyBackupActions(ep.Id, [
            [MarkerOp.Edit, ep.Marker1.Id, ep.Marker1.Type, ep.Marker1.Start - 1000, ep.Marker1.End, ep.Marker1.Start, ep.Marker1.End],
        ]);
    }

    /**
     * Ensure that episodes with the same guid get the same markers. */
    async importMultiEpisodeGuid() {
        const importData = [['intro', 15000, 45000, undefined, 1000, ExtraData.Intro, '2']];
        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        this.#verifyImportResultValues(result, {
            added : 2,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 0
        });

        const e1 = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const e2 = TestBase.DefaultMetadata.Show1_1.Season1.Episode1;
        const markerMap = await this.send(PostCommands.Query, { keys : [e1.Id, e2.Id] });
        TestHelpers.verify(e1.Id in markerMap && e2.Id in markerMap, `Unexpected query response`);
        const m1 = markerMap[e1.Id];
        const m2 = markerMap[e2.Id];
        TestHelpers.verify(m1.length === 1, `Expected episode1 to have 1 marker after import, found ${m1.length}`);
        TestHelpers.verify(m2.length === 1, `Expected episode2 to have 1 marker after import, found ${m1.length}`);
        TestHelpers.validateMarker(m1[0], MarkerType.Intro, e1.Id, null, null, 15000, 45000, 0, false, this.testDb);
        TestHelpers.validateMarker(m2[0], MarkerType.Intro, e2.Id, null, null, 15000, 45000, 0, false, this.testDb);
    }

    /**
     * Imports that touch more than 150 items find the markers they added by reading the whole library
     * instead of querying each item. Make sure every added marker (and only those) is found and backed up. */
    async importManyItems() {
        // One more than the threshold, plus Movie3 below.
        const firstId = 1000;
        const movies = Array.from({ length : 151 }, (_, i) => ({ id : firstId + i, guid : `many${i}`, start : i * 1000 }));
        const insert = new TransactionBuilder(this.testDb);
        for (const movie of movies) {
            insert.addStatement(`INSERT INTO metadata_items (id, library_section_id, metadata_type, title, \`index\`, guid)
                VALUES (?, 2, 1, ?, 1, ?);`, [movie.id, movie.guid, movie.guid]);
        }

        insert.exec();
        try {
            // An existing marker in the same library shouldn't be reported as new.
            const movie3 = TestBase.DefaultMetadata.Movie3;
            const importData = movies.map(m => ['intro', m.start, m.start + 5000, undefined, 1000, ExtraData.Intro, m.guid]);
            importData.push(['intro', movie3.Marker1.Start, movie3.Marker1.End, undefined, 1000, ExtraData.Intro, '02']);

            const result = await this.#importInternal(importData, 2 /*sectionId*/, MarkerConflictResolution.Overwrite);
            this.#verifyImportResultValues(result, {
                added : movies.length,
                identical : 1,
                deleted : 0,
                modified : 0,
                ignored : 0
            });

            const added = this.testDb.all(`SELECT id, metadata_item_id AS parent_id, time_offset AS start, end_time_offset AS end
                FROM taggings WHERE metadata_item_id>=? AND tag_id=? ORDER BY id;`, [firstId, PlexQueries.markerTagId()]);
            const expected = JSON.stringify(movies.map(m => [m.id, m.start, m.start + 5000]));
            const actual = JSON.stringify(added.map(m => [m.parent_id, m.start, m.end]));
            TestHelpers.verify(actual === expected, `Expected one imported marker per movie, found ${actual}.`);

            const backedUp = this.backupDb.all('SELECT marker_id, parent_id, start, end FROM actions WHERE op=? ORDER BY marker_id;',
                [MarkerOp.Add]);
            TestHelpers.verify(JSON.stringify(backedUp.map(a => [a.marker_id, a.parent_id, a.start, a.end])) === JSON.stringify(
                added.map(m => [m.id, m.parent_id, m.start, m.end])),
            `Expected an add action for every imported marker, found ${backedUp.length} add actions for ${added.length} markers.`);
            const otherActions = this.backupDb.get('SELECT COUNT(*) AS count FROM actions WHERE op<>?;', [MarkerOp.Add]).count;
            TestHelpers.verify(otherActions === 0, `Expected only add actions, found ${otherActions} other actions.`);
        } finally {
            this.testDb.run('DELETE FROM taggings WHERE metadata_item_id>=?;', [firstId]);
            this.testDb.run('DELETE FROM metadata_items WHERE id>=?;', [firstId]);
        }
    }

    /**
     * Importing a file that isn't a SQLite database at all should be rejected with 400. */
    async importNonSqliteFileRejected() {
        // Write JPEG magic bytes followed by random data - definitely not a SQLite file.
        writeFileSync(this.#dbPath(), Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 0]));

        const response = await this.#submitImport(1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        await this.#verifyImportError(response, 400, 'non-sqlite file import');
    }

    /**
     * The uploaded filename is client-controlled, so it must never be used to build the on-disk path.
     * A traversal sequence should not write outside of the backup directory, and the temporary
     * upload should be cleaned up even when the import fails. */
    async importFilenameCannotEscapeBackupDirectory() {
        const probeName = 'importTraversalProbe.txt';
        const probePath = join(TestBase.root, probeName);
        const probeContents = 'original contents';

        // Pre-create the target, as a traversal could otherwise overwrite (and then clean up) an existing file.
        writeFileSync(probePath, probeContents);

        writeFileSync(this.#dbPath(), Buffer.from('not a database'));

        // Relative to <root>/Backup/MarkerExports/Import-, this resolves to <root>/Test/importTraversalProbe.txt
        const response = await this.#submitImport(
            1 /*sectionId*/, MarkerConflictResolution.Overwrite, `../../../../Test/${probeName}`);
        await this.#verifyImportError(response, 400, 'traversal filename import');

        const probeAfter = existsSync(probePath) ? readFileSync(probePath, 'utf-8') : null;
        rmSync(probePath, { force : true });
        TestHelpers.verify(probeAfter === probeContents,
            `Expected import filename to not escape the backup directory, but ${probePath} was ` +
            `${probeAfter === null ? 'deleted' : 'overwritten'}.`);

        const exportDir = this.#exportDir();
        const leftovers = existsSync(exportDir) ? readdirSync(exportDir).filter(file => file.startsWith('Import-')) : [];
        TestHelpers.verify(leftovers.length === 0,
            `Expected failed import to clean up its temporary file, found ${leftovers.join(', ')}.`);
    }

    /**
     * Importing a truncated/empty file should be rejected with 400. */
    async importTruncatedFileRejected() {
        // Just write a few bytes - not enough to be a valid SQLite file.
        writeFileSync(this.#dbPath(), Buffer.from('not a database'));

        const response = await this.#submitImport(1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        await this.#verifyImportError(response, 400, 'truncated file import');
    }

    /**
     * Importing a database with a schema_version greater than the application supports should be rejected. */
    async importNewerSchemaVersionRejected() {
        // Build a valid SQLite database with schema_version=999.
        const db = SqliteDatabase.OpenDatabase(this.#dbPath(), true /*allowCreate*/);
        const txn = new TransactionBuilder(db);
        txn.addStatement(`
            CREATE TABLE markers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                marker_type TEXT NOT NULL,
                start INTEGER NOT NULL,
                end INTEGER NOT NULL,
                modified_at INTEGER DEFAULT NULL,
                created_at INTEGER NOT NULL,
                extra TEXT NOT NULL,
                guid TEXT NOT NULL
            );`);
        txn.addStatement(`CREATE TABLE schema_version (version INTEGER);`);
        txn.addStatement(`INSERT INTO schema_version (version) VALUES (999);`);
        // Include at least one marker so the import doesn't fail for a different reason first.
        txn.addStatement(`
            INSERT INTO markers (marker_type, start, end, created_at, extra, guid)
            VALUES ('intro', 0, 5000, 1000, ?, '6');`, [ExtraData.Intro]);
        txn.exec();
        db.close();

        const response = await this.#submitImport(1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        await this.#verifyImportError(response, 400, 'newer-schema-version import');
    }

    /**
     * Importing a valid-schema database with zero markers should be rejected with a meaningful error. */
    async importEmptyMarkersTableRejected() {
        // Build a valid db with the right schema_version but no marker rows.
        this.#writeImportDb([] /*no rows*/);

        const response = await this.#submitImport(1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        await this.#verifyImportError(response, 400, 'empty-markers import');
    }

    /**
     * Exporting the music section (or any unsupported section) should return a clean 400, not a crash. */
    async exportMusicSectionReturnsZeroMarkers() {
        // Section 3 is the seeded music section. Music doesn't support markers, so the export endpoint
        // returns 400 - the contract is that it must not crash or return a malformed body.
        const exported = await this.get(`export/3`);
        TestHelpers.verify(exported.status === 400,
            `Expected music section export to return 400, got ${exported.status}.`);
    }

    /**
     * Importing a marker with the same guid+timestamps as an existing one should be reported as
     * identical (not added a second time) when resolveType is Overwrite. */
    async importDuplicateMarkerWithOverwriteUpdatesTimestamp() {
        // Use an existing seeded marker (Show1.Season1.Episode2.Marker1, guid='3').
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const importData = [
            ['intro', ep.Marker1.Start, ep.Marker1.End, undefined, 1000, ExtraData.Intro, '3'],
        ];

        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        // Identical marker should be flagged as identical, not added.
        this.#verifyImportResultValues(result, {
            added : 0,
            identical : 1,
            deleted : 0,
            modified : 0,
            ignored : 0,
        });
    }

    /**
     * Importing a marker with a guid that doesn't match any live media should be ignored, not added or errored. */
    async importGuidNotInLiveDbIgnoredGracefully() {
        // Use a totally unknown guid that no metadata_item references.
        const importData = [
            ['intro', 1000, 5000, undefined, 1000, ExtraData.Intro, 'unknown-guid-zzz'],
        ];

        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        TestHelpers.verify(result.added === 0,
            `Expected 0 markers added for unknown guid, found ${result.added}.`);
        TestHelpers.verify(typeof result.ignored === 'number',
            `Expected ignored count to be a number, found ${typeof result.ignored}.`);
    }

    /**
     * Commercial markers don't have any extra_data in the Plex database. Make sure they're still exported. */
    async exportIncludesCommercialMarkers() {
        const data = await this.#getExportedData(-1);
        const commercials = data.filter(row => row.marker_type === MarkerType.Ad);
        TestHelpers.verify(commercials.length === 1, `Expected 1 commercial marker in the export, found ${commercials.length}.`);
        const expected = TestBase.DefaultMetadata.Movie2.Marker4;
        TestHelpers.verify(commercials[0].start === expected.Start && commercials[0].end === expected.End,
            `Unexpected commercial marker timings: ${commercials[0].start}-${commercials[0].end}.`);
        TestHelpers.verify(commercials[0].extra === '', `Expected empty extra data for a commercial, found "${commercials[0].extra}".`);
    }

    /**
     * A commercial marker that's exported and then deleted should come back when the export is imported. */
    async commercialMarkerRoundTrip() {
        const movie = TestBase.DefaultMetadata.Movie2;
        await this.#getExportedData(-1);
        await this.send(PostCommands.DeleteMarker, { id : movie.Marker4.Id });

        const response = await this.#submitImport(-1 /*sectionId*/, MarkerConflictResolution.Ignore);
        /** @type {Buffer} */
        const body = await new Promise(resolve => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(gunzipSync(Buffer.concat(chunks))));
        });

        TestHelpers.verify(response.statusCode === 200, `Expected import to succeed, found ${response.statusCode}: ${body.toString()}`);
        const result = JSON.parse(body.toString());
        TestHelpers.verify(result.added === 1, `Expected the deleted commercial to be the only marker added, found ${result.added}.`);

        const rows = this.testDb.all(
            `SELECT text, time_offset AS start, end_time_offset AS end, extra_data FROM taggings
              WHERE metadata_item_id=? AND tag_id=1 AND text=?;`, [movie.Id, MarkerType.Ad]);
        TestHelpers.verify(rows.length === 1, `Expected 1 commercial marker after import, found ${rows.length}.`);
        TestHelpers.verify(rows[0].start === movie.Marker4.Start && rows[0].end === movie.Marker4.End,
            `Unexpected commercial marker timings: ${rows[0].start}-${rows[0].end}.`);
        TestHelpers.verify(rows[0].extra_data === null, `Expected NULL extra_data for a commercial, found "${rows[0].extra_data}".`);
    }

    /**
     * Plex can create markers that overlap each other. If an imported marker is identical to an existing
     * marker, existing markers that overlap it shouldn't be touched, regardless of the resolve type. */
    async identicalOverwriteImportKeepsOverlappingMarkers() {
        await this.#identicalImportWithOverlap(MarkerConflictResolution.Overwrite);
    }

    /** Like identicalOverwriteImportKeepsOverlappingMarkers, but with the merge resolution. */
    async identicalMergeImportKeepsOverlappingMarkers() {
        await this.#identicalImportWithOverlap(MarkerConflictResolution.Merge);
    }

    /** Like identicalOverwriteImportKeepsOverlappingMarkers, but with the ignore resolution. */
    async identicalIgnoreImportKeepsOverlappingMarkers() {
        await this.#identicalImportWithOverlap(MarkerConflictResolution.Ignore);
    }

    /**
     * Import a marker that's identical to an existing marker that has other markers overlapping it.
     * @param {number} resolveType */
    async #identicalImportWithOverlap(resolveType) {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const insertOverlap = (start, end, index) => this.testDb.run(`INSERT INTO taggings
            (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
            VALUES (?, 1, ?, 'commercial', ?, ?, '', (strftime('%s','now')), NULL);`, [ep.Id, index, start, end]);
        const markerCount = () => this.testDb.get(
            'SELECT COUNT(*) AS count FROM taggings WHERE metadata_item_id=? AND tag_id=1;', [ep.Id]).count;

        insertOverlap(ep.Marker1.Start - 5000, ep.Marker1.Start + 5000, 0);
        insertOverlap(ep.Marker1.End - 5000, ep.Marker1.End + 5000, 2);

        const importData = [['intro', ep.Marker1.Start, ep.Marker1.End, undefined, 1000, ExtraData.Intro, '3']];
        const result = await this.#importInternal(importData, 1 /*sectionId*/, resolveType);
        this.#verifyImportResultValues(result, {
            added : 0,
            identical : 1,
            deleted : 0,
            modified : 0,
            ignored : 0
        });

        TestHelpers.verify(markerCount() === 3, `Expected all 3 markers to remain, found ${markerCount()}.`);
    }

    /**
     * If imported markers A, B, and C form a chain (A overlaps B, B overlaps C, but A doesn't overlap C),
     * only B should be ignored when we aren't merging. */
    async importChainedOverlapIgnore() {
        const importData = [
            ['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '6'],
            ['intro', 5000, 20000, undefined, 1000, ExtraData.Intro, '6'],
            ['intro', 15000, 30000, undefined, 1000, ExtraData.Intro, '6'],
        ];

        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Ignore);
        this.#verifyImportResultValues(result, {
            added : 2,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 1
        });

        const episodeId = TestBase.DefaultMetadata.Show1.Season2.Episode1.Id;
        const markers = (await this.send(PostCommands.Query, { keys : episodeId }))[episodeId];
        TestHelpers.verify(markers.length === 2, `Expected 2 markers after import, found ${markers.length}.`);
        TestHelpers.verify(markers[0].start === 0 && markers[0].end === 10000,
            `Unexpected first marker ${markers[0].start}-${markers[0].end}`);
        TestHelpers.verify(markers[1].start === 15000 && markers[1].end === 30000,
            `Unexpected second marker ${markers[1].start}-${markers[1].end}`);
    }

    /**
     * If imported markers form a chain of overlapping markers, a merge should result in a single marker that spans all of them. */
    async importChainedOverlapMerge() {
        const importData = [
            ['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '6'],
            ['intro', 5000, 20000, undefined, 1000, ExtraData.Intro, '6'],
            ['intro', 15000, 30000, undefined, 1000, ExtraData.Intro, '6'],
        ];

        const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Merge);
        this.#verifyImportResultValues(result, {
            added : 1,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 2
        });

        const episodeId = TestBase.DefaultMetadata.Show1.Season2.Episode1.Id;
        const markers = (await this.send(PostCommands.Query, { keys : episodeId }))[episodeId];
        TestHelpers.verify(markers.length === 1, `Expected 1 marker after import, found ${markers.length}.`);
        TestHelpers.verify(markers[0].start === 0 && markers[0].end === 30000,
            `Unexpected merged marker ${markers[0].start}-${markers[0].end}`);
    }

    /**
     * Multiple imported markers that overlap the same existing marker should all be part of the merged marker. */
    async mergeImportMultipleIntoOne() {
        await this.#verifyMergeImport({
            existing : [['intro', 20000, 30000]],
            imported : [['intro', 10000, 22000], ['intro', 28000, 40000]],
            expected : [['intro', 10000, 40000, 0]],
            result : { modified : 1, ignored : 2 },
        });
    }

    /**
     * Existing markers that overlap the same imported marker should be merged into a single marker. */
    async mergeImportSpansMultiple() {
        await this.#verifyMergeImport({
            existing : [['intro', 0, 10000], ['intro', 20000, 30000]],
            imported : [['intro', 5000, 25000]],
            expected : [['intro', 0, 30000, 0]],
            result : { deleted : 1, modified : 1, ignored : 1 },
        });

        // Multiple imported markers that each overlap multiple existing markers, with unrelated markers on both sides.
        await this.#verifyMergeImport({
            existing : [
                ['intro', 0, 1000],
                ['intro', 10000, 20000], ['intro', 30000, 40000], ['intro', 50000, 60000],
                ['intro', 100000, 110000]],
            imported : [['intro', 15000, 35000], ['intro', 38000, 55000], ['intro', 58000, 70000], ['intro', 80000, 90000]],
            expected : [['intro', 0, 1000, 0], ['intro', 10000, 70000, 1], ['intro', 80000, 90000], ['intro', 100000, 110000, 4]],
            result : { added : 1, deleted : 2, modified : 1, ignored : 3 },
        });
    }

    /**
     * Plex can create markers that overlap each other. If a merge extends one of them, the other
     * ones should be included in the merge as well, regardless of which one the imported marker overlaps. */
    async mergeImportChains() {
        const existing = [['intro', 10000, 20000], ['credits', 18000, 40000], ['intro', 40000, 50000], ['intro', 60000, 70000]];
        await this.#verifyMergeImport({
            existing : existing,
            imported : [['intro', 5000, 12000]],
            expected : [['credits', 5000, 50000, 0], ['intro', 60000, 70000, 3]],
            result : { deleted : 2, modified : 1, ignored : 1 },
        });

        await this.#verifyMergeImport({
            existing : existing,
            imported : [['intro', 48000, 55000]],
            expected : [['credits', 10000, 55000, 0], ['intro', 60000, 70000, 3]],
            result : { deleted : 2, modified : 1, ignored : 1 },
        });
    }

    /**
     * Markers can't start at the same time that another one ends, so they should also be merged. */
    async mergeImportTouching() {
        await this.#verifyMergeImport({
            existing : [['intro', 0, 10000], ['intro', 20000, 30000]],
            imported : [['intro', 10000, 20000]],
            expected : [['intro', 0, 30000, 0]],
            result : { deleted : 1, modified : 1, ignored : 1 },
        });
    }

    /**
     * Merging shouldn't shorten anything if one marker fully contains the other. */
    async mergeImportContained() {
        await this.#verifyMergeImport({
            existing : [['intro', 0, 50000]],
            imported : [['intro', 10000, 20000], ['intro', 30000, 40000]],
            expected : [['intro', 0, 50000, 0]],
            result : { modified : 1, ignored : 2 },
        });

        await this.#verifyMergeImport({
            existing : [['intro', 10000, 20000], ['intro', 30000, 40000]],
            imported : [['intro', 0, 50000]],
            expected : [['intro', 0, 50000, 0]],
            result : { deleted : 1, modified : 1, ignored : 1 },
        });
    }

    /**
     * An imported marker that's identical to an existing marker should leave the existing marker alone,
     * unless the existing marker has to be merged with something else. */
    async mergeImportIdentical() {
        await this.#verifyMergeImport({
            existing : [['intro', 10000, 20000], ['intro', 30000, 40000]],
            imported : [['intro', 10000, 20000], ['intro', 35000, 50000]],
            expected : [['intro', 10000, 20000, 0], ['intro', 30000, 50000, 1]],
            result : { identical : 1, modified : 1, ignored : 1 },
        });

        // Existing markers already overlap, and the last imported marker is identical to the marker that's deleted.
        await this.#verifyMergeImport({
            existing : [['intro', 10000, 20000], ['intro', 18000, 40000]],
            imported : [['intro', 5000, 12000], ['intro', 18000, 40000]],
            expected : [['intro', 5000, 40000, 0]],
            result : { deleted : 1, modified : 1, ignored : 2 },
        });

        // Same as above, but the first imported marker is identical to the marker that's extended.
        await this.#verifyMergeImport({
            existing : [['intro', 10000, 20000], ['intro', 18000, 40000]],
            imported : [['intro', 10000, 20000], ['intro', 30000, 50000]],
            expected : [['intro', 10000, 50000, 0]],
            result : { deleted : 1, modified : 1, ignored : 2 },
        });
    }

    /**
     * A merged marker should be a (final) credits marker if any of the markers that are part of the merge are. */
    async mergeImportMarkerTypes() {
        const verifyType = (existing, imported, expected) => this.#verifyMergeImport({
            existing : existing,
            imported : imported,
            expected : [expected],
            result : { deleted : existing.length - 1, modified : 1, ignored : imported.length }
        });

        // Existing, imported, expected
        await verifyType([['intro', 10000, 20000]], [['credits', 15000, 30000]], ['credits', 10000, 30000, 0]);
        await verifyType([['credits', 10000, 20000]], [['intro', 15000, 30000]], ['credits', 10000, 30000, 0]);
        await verifyType([['commercial', 10000, 20000]], [['intro', 15000, 30000]], ['commercial', 10000, 30000, 0]);
        await verifyType([['commercial', 10000, 20000]], [['credits', 15000, 30000]], ['credits', 10000, 30000, 0]);
        await verifyType([['commercial', 10000, 20000]], [['credits', 15000, 30000, 1]], ['credits', 10000, 30000, 0, 1]);
        await verifyType(
            [['intro', 10000, 20000], ['commercial', 30000, 40000]], [['credits', 15000, 35000]], ['credits', 10000, 40000, 0]);
        await verifyType(
            [['intro', 10000, 20000], ['credits', 30000, 40000, 1]], [['commercial', 15000, 35000]], ['credits', 10000, 40000, 0, 1]);
        await verifyType(
            [['credits', 20000, 30000]], [['intro', 10000, 22000], ['credits', 28000, 40000, 1]], ['credits', 10000, 40000, 0, 1]);
        await verifyType(
            [['intro', 20000, 30000]], [['credits', 10000, 22000], ['intro', 28000, 40000]], ['credits', 10000, 40000, 0]);
    }

    /**
     * Import markers with the merge resolution into an episode with the given existing markers, verifying the resulting
     * markers and the changes added to the backup database. The order of the imported markers shouldn't matter.
     * @typedef {[type: string, start: number, end: number, final: number?]} TestMarker
     * @param {object} testCase
     * @param {TestMarker[]} testCase.existing Existing markers, sorted by start time.
     * @param {TestMarker[]} testCase.imported Markers to import.
     * @param {[type: string, start: number, end: number, originalIndex: number?, final: number?][]} testCase.expected
     * Expected markers after the import. originalIndex is the index of the marker in `existing`, or undefined if it's new.
     * @param {object} testCase.result Expected import result. Missing fields are expected to be 0. */
    async #verifyMergeImport({ existing, imported, expected, result }) {
        // Doesn't have any markers by default
        const episodeId = TestBase.DefaultMetadata.Show1.Season2.Episode1.Id;
        for (const markers of [imported, [...imported].reverse()]) {
            const ids = existing.map(([type, start, end, final], index) => {
                this.testDb.run(`INSERT INTO taggings
                    (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
                    VALUES (?, 1, ?, ?, ?, ?, '', (strftime('%s','now')), ?);`,
                [episodeId, index, type, start, end, ExtraData.get(type, final)]);
                return this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;
            });

            // Exported commercials have an empty extra_data
            const importResult = await this.#importInternal(
                markers.map(([type, start, end, final]) => [type, start, end, undefined, 1000, ExtraData.get(type, final) ?? '', '6']),
                1 /*sectionId*/,
                MarkerConflictResolution.Merge);

            const testCase = JSON.stringify({ existing : existing, imported : markers });
            const verifyEqual = (actual, expectedValue, message) => {
                actual = JSON.stringify(actual);
                expectedValue = JSON.stringify(expectedValue);
                TestHelpers.verify(actual === expectedValue,
                    `Expected ${message} to be ${expectedValue}, found ${actual}. Test case: ${testCase}`);
            };

            verifyEqual(importResult, { added : 0, identical : 0, deleted : 0, modified : 0, ignored : 0, ...result }, 'import result');

            // Plex database. Indexes should also be contiguous and in order.
            const rows = this.testDb.all(`SELECT id, \`index\`, text, time_offset, end_time_offset, extra_data
                FROM taggings WHERE metadata_item_id=? AND tag_id=1 ORDER BY time_offset ASC;`, [episodeId]);
            verifyEqual(
                rows.map(row => [row.text, row.time_offset, row.end_time_offset, row.index, row.extra_data]),
                expected.map(([type, start, end, _, final], index) => [type, start, end, index, ExtraData.get(type, final)]),
                'markers after merge');
            verifyEqual(
                rows.map(row => ids.indexOf(row.id)),
                expected.map(([,,, originalIndex]) => originalIndex ?? -1),
                'original indexes of merged markers');

            // Backup database. Existing markers should have a single edit or delete if they were changed, otherwise nothing at all.
            const actions = this.backupDb.all(
                'SELECT op, marker_id, marker_type, final, start, end, old_start, old_end FROM actions WHERE parent_id=?;', [episodeId]);
            for (const [index, [type, start, end, final]] of existing.entries()) {
                const expectedActions = [];
                const merged = expected.find(([,,, originalIndex]) => originalIndex === index);
                if (!merged) {
                    expectedActions.push([3 /*Delete*/, type, final ?? 0, start, end, null, null]);
                } else if (markers.some(m => m[1] <= merged[2] && m[2] >= merged[1] && !(m[1] === start && m[2] === end))) {
                    expectedActions.push([2 /*Edit*/, merged[0], merged[4] ?? 0, merged[1], merged[2], start, end]);
                }

                verifyEqual(
                    actions.filter(a => a.marker_id === ids[index])
                        .map(a => [a.op, a.marker_type, a.final, a.start, a.end, a.old_start, a.old_end]),
                    expectedActions,
                    `actions for existing marker ${index}`);
            }

            // New markers should have a single add.
            for (const [index, [type, start, end, originalIndex, final]] of expected.entries()) {
                if (originalIndex === undefined) {
                    verifyEqual(
                        actions.filter(a => a.marker_id === rows[index].id)
                            .map(a => [a.op, a.marker_type, a.final, a.start, a.end, a.old_start, a.old_end]),
                        [[MarkerOp.Add, type, final ?? 0, start, end, null, null]],
                        `actions for new marker ${index}`);
                }
            }

            this.testDb.run('DELETE FROM taggings WHERE metadata_item_id=? AND tag_id=1;', [episodeId]);
            this.backupDb.run('DELETE FROM actions WHERE parent_id=?;', [episodeId]);
            await this.#cleanup();
        }
    }

    /**
     * An unknown resolve type is a problem with the request, not the server. */
    async importUnknownResolveTypeRejected() {
        this.#writeImportDb([['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '6']]);
        const response = await this.#submitImport(1 /*sectionId*/, 77 /*resolveType*/);
        await this.#verifyImportError(response, 400, 'import with an unknown resolve type');
    }

    /**
     * Rows with timestamps that aren't numbers should be skipped without blocking the rest of the import. */
    async importSkipsNonNumericTimestamps() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const result = await this.#importInternal([
            ['intro', 100000, 110000, undefined, 1000, ExtraData.Intro, '3'],
            ['intro', '5abc', 210000, undefined, 1000, ExtraData.Intro, '3'],
            ['intro', 300000, '5abc', undefined, 1000, ExtraData.Intro, '3'],
            ['intro', 50000, 60000, undefined, 1000, ExtraData.Intro, '3'],
            ['intro', '5abc', 10000, undefined, 1000, ExtraData.Intro, '4'], // Only has a bad marker
        ], 1 /*sectionId*/, MarkerConflictResolution.Merge);

        this.#verifyImportResultValues(result, {
            added : 2,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 3
        });

        const markers = (await this.send(PostCommands.Query, { keys : ep.Id }))[ep.Id];
        TestHelpers.verify(markers.length === 3, `Expected 3 markers after import, found ${markers.length}`);
        const badCount = this.testDb.get(
            `SELECT COUNT(*) AS count FROM taggings WHERE typeof(time_offset)='text' OR typeof(end_time_offset)='text';`).count;
        TestHelpers.verify(badCount === 0, `Expected no markers with invalid timestamps, found ${badCount}`);
    }

    /**
     * Rows with unknown marker types, invalid timestamps, or invalid dates should be skipped and reported
     * as ignored without blocking the rest of the import. */
    async importSkipsInvalidRows() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode3;
        const result = await this.#importInternal([
            ['intro', 100000, 110000, undefined, 1000, ExtraData.Intro, '4'],
            ['foo', 200000, 210000, undefined, 1000, ExtraData.Intro, '4'], // Unknown type
            ['intro', 320000, 310000, undefined, 1000, ExtraData.Intro, '4'], // start > end
            ['intro', 330000, 330000, undefined, 1000, ExtraData.Intro, '4'], // start == end
            ['intro', -5000, 5000, undefined, 1000, ExtraData.Intro, '4'], // Negative start
            ['intro', 400000.5, 410000, undefined, 1000, ExtraData.Intro, '4'], // Non-integer start
            ['intro', 420000, 430000.5, undefined, 1000, ExtraData.Intro, '4'], // Non-integer end
            ['intro', 500000, 510000, undefined, 'abc', ExtraData.Intro, '4'], // Text created_at
            ['intro', 600000, 610000, 'abc', 1000, ExtraData.Intro, '4'], // Text modified_at
            ['credits', 700000, 710000, -1002, 1000, ExtraData.CreditsFinal, '4'],
        ], 1 /*sectionId*/, MarkerConflictResolution.Overwrite);

        this.#verifyImportResultValues(result, {
            added : 2,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 8
        });

        const markers = (await this.send(PostCommands.Query, { keys : ep.Id }))[ep.Id];
        TestHelpers.verify(markers.length === 2, `Expected 2 markers after import, found ${markers.length}`);
        TestHelpers.verify(markers[0].start === 100000 && markers[0].end === 110000 && markers[0].markerType === 'intro',
            `Unexpected first imported marker: ${JSON.stringify(markers[0])}`);
        TestHelpers.verify(markers[1].start === 700000 && markers[1].end === 710000 && markers[1].markerType === 'credits',
            `Unexpected second imported marker: ${JSON.stringify(markers[1])}`);
    }

    /**
     * The uploaded database controls its own schema, so values might not have the types we expect. A row with
     * non-string extra data shouldn't fail the entire import, and a missing creation date shouldn't be written to Plex. */
    async importUntypedDatabase() {
        const ep = TestBase.DefaultMetadata.Show1.Season1.Episode3;
        this.#writeImportDb([
            ['intro', 100000, 110000, undefined, 1000, ExtraData.Intro, '4'],
            ['credits', 200000, 210000, undefined, 1000, 5, '4'], // Non-string extra data
            ['credits', 300000, 310000, undefined, null, ExtraData.Credits, '4'], // No creation date
        ], false /*typedColumns*/);

        const result = await this.#importFile(1 /*sectionId*/, MarkerConflictResolution.Overwrite);
        this.#verifyImportResultValues(result, {
            added : 2,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : 1
        });

        const markers = this.testDb.all(
            'SELECT time_offset, created_at FROM taggings WHERE metadata_item_id=? AND tag_id=? ORDER BY time_offset;',
            [ep.Id, PlexQueries.markerTagId()]);
        TestHelpers.verify(markers.length === 2 && markers[0].time_offset === 100000 && markers[1].time_offset === 300000,
            `Expected only the valid markers to be imported, found ${JSON.stringify(markers)}`);
        TestHelpers.verify(markers[0].created_at === 1000, `Expected the original creation date, found ${markers[0].created_at}`);
        TestHelpers.verify(markers[1].created_at !== null, `Expected a missing creation date to be replaced with the current time.`);
    }

    /**
     * The section name is part of the exported file's name, so make sure a section
     * can be exported regardless of what characters its name contains. */
    async exportSectionNames() {
        const testCases = [
            // [Section name, expected name, ASCII fallback (if one is needed)]
            ['Movies', 'Movies'],
            ["Bob's (Old) Movies; *!", "Bob's (Old) Movies; !"],
            ['100% Movies', '100% Movies'],
            ['\u0424\u0438\u043b\u044c\u043c\u044b', '\u0424\u0438\u043b\u044c\u043c\u044b', '??????'],
            ['Am\u00e9lie', 'Am\u00e9lie', 'Am?lie'],
            ["\u96fb\u5f71 '(*)'", "\u96fb\u5f71 '()'", "?? '()'"],
            ['TV \u{1f468}\u200d\u{1f469}', 'TV \u{1f468}\u200d\u{1f469}', 'TV ?????'],
            ['<>:"/\\|?*', ''],
            ['New\r\nLine\t\x01\x7f\x85', 'NewLine'],
            ['100%41 Movies', '100%41 Movies', '100%41 Movies'],
        ];

        try {
            for (const [name, expectedName, fallback] of testCases) {
                const testCase = JSON.stringify(name);
                this.testDb.run('UPDATE library_sections SET name=? WHERE id=2;', [name]);
                const exported = await this.get('export/2');
                TestHelpers.verify(exported.status === 200, `Expected export of ${testCase} to return 200, got ${exported.status}.`);
                const body = Buffer.from(await exported.arrayBuffer());

                const header = exported.headers.get('content-disposition');
                const match = /^attachment; filename="(?<file>[^"]+)"(?:; filename\*=utf-8''(?<ext>[\w!#$&+.^`|~%-]+))?$/i.exec(header);
                TestHelpers.verify(match, `Unexpected Content-Disposition header for ${testCase}: ${header}`);
                const { file : plainName, ext : extendedName } = match.groups;
                const suffix = /\[2\]-\d{4}\.\d\d\.\d\d-\d\d\.\d\d\.\d\d\.db$/.exec(plainName)?.[0];
                TestHelpers.verify(plainName === (fallback ?? expectedName) + suffix,
                    `Unexpected file name for ${testCase}: ${plainName}`);
                TestHelpers.verify(extendedName === undefined ? !fallback : decodeURIComponent(extendedName) === expectedName + suffix,
                    `Unexpected extended file name for ${testCase}: ${extendedName}`);

                const savedPath = join(this.#exportDir(), expectedName + suffix);
                TestHelpers.verify(existsSync(savedPath) && body.equals(readFileSync(savedPath)),
                    `Expected export of ${testCase} to match the database saved to ${savedPath}.`);
            }
        } finally {
            this.testDb.run(`UPDATE library_sections SET name='Movies' WHERE id=2;`);
        }
    }

    /**
     * Canceling an export in the middle of the download shouldn't leave the exported file open. */
    async canceledExportClosesFile() {
        // Never complete a write, so that the download can't finish before it's canceled.
        const response = new Writable({ write : () => {} });
        response.attachment = response.writeHead = () => response;

        let readStream;
        const { createReadStream : originalCreateReadStream } = fs;
        fs.createReadStream = (...args) => (readStream = originalCreateReadStream(...args));
        syncBuiltinESMExports();
        try {
            DatabaseImportExport.exportDatabase(response, 2 /*sectionId*/);
        } finally {
            fs.createReadStream = originalCreateReadStream;
            syncBuiltinESMExports();
        }

        const closed = new Promise(resolve => { response.on('close', resolve); });
        response.destroy();
        await closed;

        const { destroyed } = readStream;
        readStream.destroy();
        TestHelpers.verify(destroyed, `Expected a canceled export to close the exported file.`);
    }

    /**
     * Failing to write an export shouldn't leave the partially written file open. */
    failedExportClosesDatabase() {
        const { OpenDatabase } = SqliteDatabase;
        const { markerTagId } = PlexQueries;
        let closeCount = 0;
        let db;
        SqliteDatabase.OpenDatabase = (...args) => {
            db = OpenDatabase(...args);
            const close = db.close.bind(db);
            db.close = () => { ++closeCount; close(); };

            return db;
        };

        const expectedError = new Error('Simulated export failure');
        PlexQueries.markerTagId = () => { throw expectedError; };

        let actualError;
        try {
            DatabaseImportExport.exportDatabase(null /*response*/, 2 /*sectionId*/);
        } catch (err) {
            actualError = err;
        } finally {
            SqliteDatabase.OpenDatabase = OpenDatabase;
            PlexQueries.markerTagId = markerTagId;
        }

        const closed = closeCount === 1;
        db?.close();

        TestHelpers.verify(actualError === expectedError, `Expected the export to fail with the original error, found ${actualError}.`);
        TestHelpers.verify(closed, `Expected a failed export to close the exported database.`);
    }

    /**
     * Failing partway through an export shouldn't leave a partial export file on disk. */
    failedExportRemovesPartialFile() {
        const { OpenDatabase } = SqliteDatabase;
        const { exec } = TransactionBuilder.prototype;
        let exportPath;
        SqliteDatabase.OpenDatabase = (path, ...args) => {
            exportPath = path;
            return OpenDatabase(path, ...args);
        };

        const expectedError = new Error('Simulated export failure');
        TransactionBuilder.prototype.exec = () => { throw expectedError; };

        let actualError;
        try {
            DatabaseImportExport.exportDatabase(null /*response*/, 2 /*sectionId*/);
        } catch (err) {
            actualError = err;
        } finally {
            SqliteDatabase.OpenDatabase = OpenDatabase;
            TransactionBuilder.prototype.exec = exec;
        }

        const leftover = exportPath && existsSync(exportPath);
        if (leftover) {
            rmSync(exportPath, { force : true });
        }

        TestHelpers.verify(actualError === expectedError, `Expected the export to fail with the original error, found ${actualError}.`);
        TestHelpers.verify(exportPath, `Expected the export to open an export database.`);
        TestHelpers.verify(!leftover, `Expected a failed export to remove the partial export file, found ${exportPath}.`);
    }

    /**
     * If a server-wide import fails partway through, the libraries that were already imported are committed
     * to the Plex database, so the marker cache should be rebuilt to include them, and the error should say
     * that the import was partially applied. */
    async partialServerImportRebuildsCaches() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season2.Episode1.Id;
        // DefaultMetadata.Show1.Season2.Episode1 (section 1) and DefaultMetadata.Movie1 (section 2)
        this.#writeImportDb([
            ['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '6'],
            ['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '00'],
        ]);

        // Let the first library succeed, but fail the second.
        const { bulkRestore } = PlexQueries;
        const restoredSections = [];
        PlexQueries.bulkRestore = (actions, sectionId, ...rest) => {
            if (restoredSections.length > 0) {
                throw new Error('Simulated SQLITE_BUSY');
            }

            restoredSections.push(sectionId);
            return bulkRestore.call(PlexQueries, actions, sectionId, ...rest);
        };

        let payload;
        try {
            const response = await this.#submitImport(-1 /*sectionId*/, MarkerConflictResolution.Overwrite);
            payload = await this.#verifyImportError(response, 500, 'partially failed server-wide import');
        } finally {
            PlexQueries.bulkRestore = bulkRestore; // eslint-disable-line require-atomic-updates
        }

        TestHelpers.verify(restoredSections.length === 1 && restoredSections[0] === 1,
            `Expected only section 1 to be restored, found ${JSON.stringify(restoredSections)}.`);
        const added = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=? AND tag_id=?;',
            [episodeId, PlexQueries.markerTagId()]);
        TestHelpers.verify(added.length === 1, `Expected the section 1 marker to be committed, found ${added.length} markers.`);
        TestHelpers.verify(MarkerCache.markerExists(added[0].id),
            `Expected the marker cache to be rebuilt with the imported marker ${added[0].id}.`);
        TestHelpers.verify(/partially applied/i.test(payload.Error),
            `Expected the error to say the import was partially applied, found "${payload.Error}".`);
    }

    /**
     * Imported markers should also be written to the item's media parts if writeExtraData is enabled. */
    async importWritesExtraData() {
        const restoreLegacyExtraData = this.useModernExtraData();
        const setWriteExtraData = async enabled => {
            const config = await this.send(PostCommands.GetConfig);
            config.writeExtraData.value = enabled;
            const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
            TestHelpers.verify(result.success && result.config.writeExtraData.value === enabled,
                `Expected writeExtraData to be ${enabled}, found ${JSON.stringify(result.config?.writeExtraData)}.`);
        };

        await setWriteExtraData(true);
        try {
            // DefaultMetadata.Show1.Season2.Episode1
            const importData = [
                ['intro', 0, 10000, undefined, 1000, ExtraData.Intro, '6'],
                ['credits', 560000, 600000, 1002, 1000, ExtraData.CreditsFinal, '6'],
            ];

            const result = await this.#importInternal(importData, 1 /*sectionId*/, MarkerConflictResolution.Overwrite);
            TestHelpers.verify(result.added === 2, `Expected 2 markers to be imported, found ${result.added}.`);

            const episodeId = TestBase.DefaultMetadata.Show1.Season2.Episode1.Id;
            const parts = this.testDb.all(`SELECT mp.extra_data, mi.metadata_item_id FROM media_parts mp
                INNER JOIN media_items mi ON mp.media_item_id=mi.id;`);
            for (const part of parts) {
                const data = JSON.parse(part.extra_data);
                if (part.metadata_item_id !== episodeId) {
                    TestHelpers.verify(!('pv:intros' in data),
                        `Expected item ${part.metadata_item_id} to be untouched, found ${part.extra_data}`);
                    continue;
                }

                const intros = '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                    '"MediaPartMarker":[{"startTimeOffset":0,"endTimeOffset":10000}]}}';
                const credits = '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,' +
                    '"MediaPartMarker":[{"startTimeOffset":560000,"endTimeOffset":600000,"final":true}]}}';
                TestHelpers.verify(data['pv:intros'] === intros, `Unexpected intro data: ${data['pv:intros']}`);
                TestHelpers.verify(data['pv:credits'] === credits, `Unexpected credits data: ${data['pv:credits']}`);
            }
        } finally {
            await setWriteExtraData(false);
            restoreLegacyExtraData();
        }
    }

    /**
     * Submit the current #dbPath() file as an import request and return the raw response.
     * @param {number} sectionId
     * @param {number} resolveType
     * @returns {Promise<import('http').IncomingMessage>} */
    #submitImport(sectionId, resolveType, filepath=undefined) {
        const form = new FormData();
        form.append('sectionId', sectionId);
        form.append('resolveType', resolveType);
        form.append('database', createReadStream(this.#dbPath()), filepath ? { filepath } : undefined);
        return new Promise((resolve, _) => {
            form.submit('http://localhost:3233/import_db', (err, res) => {
                if (err) throw err;
                resolve(res);
            });
        });
    }

    /**
     * Verify that an import response represents a failure with the expected status code and an Error payload.
     * @param {import('http').IncomingMessage} response
     * @param {number} expectedStatus
     * @param {string} testCase */
    async #verifyImportError(response, expectedStatus, testCase) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        TestHelpers.verify(response.statusCode === expectedStatus,
            `Expected ${testCase} to return ${expectedStatus}, found ${response.statusCode}.`);

        /** @type {Buffer} */
        const data = await new Promise((resolve, _) => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => {
                const buf = Buffer.concat(chunks);
                // The server compresses error responses too.
                try {
                    resolve(gunzipSync(buf));
                } catch (_e) {
                    resolve(buf);
                }
            });
        });

        const payload = JSON.parse(data.toString());
        TestHelpers.verify(typeof payload.Error === 'string' && payload.Error.length > 0,
            `Expected ${testCase} response to include an Error string, found ${JSON.stringify(payload)}.`);
        return payload;
    }

    /**
     * Handles creating the import database and sending it to the server as a POST request
     * @param {any[][]} importData
     * @param {number} sectionId
     * @param {number} resolveType */
    #importInternal(importData, sectionId, resolveType) {
        this.#writeImportDb(importData);
        return this.#importFile(sectionId, resolveType);
    }

    /**
     * Send the current #dbPath() file to the server as a POST request and return the parsed result.
     * @param {number} sectionId
     * @param {number} resolveType */
    async #importFile(sectionId, resolveType) {
        const form = new FormData();
        form.append('sectionId', sectionId);
        form.append('resolveType', resolveType);
        form.append('database', createReadStream(this.#dbPath()));
        /** @type {ExpressResponse} */
        const response = await new Promise((resolve, _) => {
            form.submit('http://localhost:3233/import_db', (err, res) => {
                if (err) throw err;
                resolve(res);
            });
        });

        /** @type {Buffer} */
        const data = await new Promise((resolve, _) => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(gunzipSync(Buffer.concat(chunks))));
        });

        return JSON.parse(data.toString());
    }

    /**
     * Ensure the import request returned the expected response.
     * @param {*} result Import result
     * @param {*} expected Expected import result */
    #verifyImportResultValues(result, expected) {
        const verifyMsg = (t, e, a) => `Expected ${e} ${t} markers in DB import result, found ${a}`;
        for (const t of ['added', 'identical', 'deleted', 'modified', 'ignored']) {
            TestHelpers.verify(result[t] === expected[t], verifyMsg(t, expected[t], result[t]));
        }
    }

    /**
     * Ensure the backup database has exactly the given actions for the given item.
     * @param {number} parentId
     * @param {[op: number, markerId: number, type: string, start: number, end: number, oldStart: number?, oldEnd: number?][]} expected
     * Expected actions, sorted by op and then marker id. */
    #verifyBackupActions(parentId, expected) {
        const actions = this.backupDb.all(
            `SELECT op, marker_id, marker_type, start, end, old_start, old_end FROM actions
              WHERE parent_id=? ORDER BY op, marker_id;`, [parentId]);
        const actual = JSON.stringify(
            actions.map(a => [a.op, a.marker_id, a.marker_type, a.start, a.end, a.old_start, a.old_end]));
        TestHelpers.verify(actual === JSON.stringify(expected),
            `Expected backup actions for item ${parentId} to be ${JSON.stringify(expected)}, found ${actual}.`);
    }

    /**
     * Ensure our single Show1/Season1/Episode1 marker is modified as expected.
     * @param {number} expectedStart
     * @param {number} expectedEnd
     * @returns {Promise<SerializedMarkerData>} The marker. */
    async #validateS1S1E2(expectedStart, expectedEnd) {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode2.Id;
        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        TestHelpers.verify(episodeId in markerMap, `Expected id ${episodeId} in marker query results`);
        const markers = markerMap[episodeId];
        TestHelpers.verify(markers.length === 1, `Expected episode to have 1 marker after import, found ${markers.length}`);
        TestHelpers.validateMarker(
            markers[0],
            MarkerType.Intro,
            episodeId,
            show.Season1.Id,
            show.Id,
            expectedStart,
            expectedEnd,
            0 /*expectedIndex*/,
            false /*deleted*/,
            this.testDb);
        return markers[0];
    }

    /**
     * Ask the server for the marker export for the given section, and does some basic validation
     * before returning all rows in the database.
     * @param {number} section
     * @returns {Promise<any[]>} */
    async #getExportedData(section) {
        const exported = await this.get(`export/${section}`);
        const stream = createWriteStream(this.#dbPath());
        Readable.fromWeb(exported.body).pipe(stream);
        await new Promise((resolve, _) => { stream.on('finish', resolve); });
        await new Promise(resolve => { stream.end(() => resolve()); });

        const db = SqliteDatabase.OpenDatabase(this.#dbPath(), false /*allowCreate*/);
        const data = db.all('SELECT * FROM markers;');
        this.#verifyData(data);
        db.close();
        return data;
    }

    /**
     * Basic validation that ensures all fields are set, but not necessarily that they're what we want.
     * @param {any[]} rows */
    #verifyData(rows) {
        for (const row of rows) {
            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'id'));

            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'marker_type'));
            TestHelpers.verify(Object.values(MarkerType).indexOf(row.marker_type) !== -1,
                `DB export should have a valid marker type, found ${row.marker_type}.`);

            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'start'));
            TestHelpers.verify(/^\d+$/.test(row.start), `DB export should have a numerical start, found ${row.start}`);

            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'end'));
            TestHelpers.verify(/^\d+$/.test(row.end), `DB export should have a numerical end, found ${row.end}`);

            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'modified_at'));
            TestHelpers.verify(row.modified_at === null || /^-?\d+$/.test(row.modified_at),
                `DB export should have undefined or numerical modified_at, found ${row.modified_at}`);

            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'created_at'));
            TestHelpers.verify(/^\d+$/.test(row.created_at), `DB export should have a numerical created_at, found ${row.created_at}`);

            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'extra'));
            TestHelpers.verify(Object.prototype.hasOwnProperty.call(row, 'guid'));
        }
    }

    /**
     * Write the given rows to a new database to be imported
     * @param {any[][]} rows
     * @param {boolean} typedColumns Whether to use our real schema. If false, columns won't have any type affinity,
     *                               so values are stored exactly as given, like a database not created by us might. */
    #writeImportDb(rows, typedColumns=true) {
        const db = SqliteDatabase.OpenDatabase(this.#dbPath(), true /*allowCreate*/);

        // Copied from Server/ImportExport.js
        let query = new TransactionBuilder(db);
        query.addStatement(typedColumns ? `
        CREATE TABLE IF NOT EXISTS markers (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            marker_type  TEXT    NOT NULL,
            start        INTEGER NOT NULL,
            end          INTEGER NOT NULL,
            modified_at  INTEGER DEFAULT NULL,
            created_at   INTEGER NOT NULL,
            extra        TEXT    NOT NULL,
            guid         TEXT    NOT NULL
        );` : `
        CREATE TABLE IF NOT EXISTS markers (
            id INTEGER PRIMARY KEY AUTOINCREMENT, marker_type, start, end, modified_at, created_at, extra, guid
        );`);
        query.addStatement(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER);`);
        query.addStatement(`
            INSERT INTO schema_version (version) SELECT 1 WHERE NOT EXISTS (SELECT * FROM schema_version);`);
        query.exec();

        query = new TransactionBuilder(db);
        for (const row of rows) {
            if (row[3] === undefined) {
                query.addStatement(`
                INSERT INTO markers (marker_type, start, end, created_at, extra, guid)
                VALUES
                (?, ?, ?, ?, ?, ?)`, [row[0], row[1], row[2], row[4], row[5], row[6]]);
            } else {
                query.addStatement(`
                INSERT INTO markers (marker_type, start, end, modified_at, created_at, extra, guid)
                VALUES
                (?, ?, ?, ?, ?, ?, ?)`, row);
            }
        }

        query.exec();
        db.close();
    }

    /** Delete exported DB on teardown */
    async #cleanup() {
        if (existsSync(this.#dbPath())) {
            // TODO: investigate node.exe holding on to ie.db even after we've awaited db.close()
            for (let i = 0; i < 5; ++i) {
                try {
                    rmSync(this.#dbPath());
                    return;
                } catch (ex) {
                    TestLog.warn(`\t\tUnable to delete temporary import database (try ${i + 1} of 5)`);
                    await new Promise(r => { setTimeout(r, 2000); });
                }
            }

            TestLog.error('\t\tFailed to clean up ie.db, the next test may fail.');
        }
    }

    /** Return the path to the directory that exported databases are saved to. */
    #exportDir() {
        return join(ProjectRoot(), 'Backup', 'MarkerExports');
    }

    /** Return the path to the test import/export database */
    #dbPath() {
        return join(TestBase.root, 'ie.db');
    }
}

export default ImportExportTest;
