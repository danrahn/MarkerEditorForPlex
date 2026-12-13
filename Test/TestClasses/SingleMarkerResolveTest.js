import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { BulkMarkerResolveType } from '../../Shared/PlexTypes.js';
import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { ExtraData } from '../../Server/PlexQueryManager.js';
import { MarkerCache } from '../../Server/MarkerCacheManager.js';
import { MarkerOp } from '../../Server/MarkerBackupManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';

/** @typedef {!import('../../Shared/PlexTypes').SerializedMarkerResolveResult} SerializedMarkerResolveResult */

/** @typedef {{ id?: number, index: number, text: string, start: number, end: number, final?: boolean }} ExpectedMarker */

/**
 * Show3, Season1, Episode2, which has an intro (15-45s), credits (300-345s), and final credits (360-370s) */
const Episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;

/**
 * Tests adding and editing a single marker that overlaps existing markers, resolving the overlap by
 * merging or overwriting the existing markers.
 */
class SingleMarkerResolveTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.addOverlapWithoutResolveTypeFails,
            this.editOverlapWithoutResolveTypeFails,
            this.addOverlapWithFailResolveTypeFails,
            this.invalidResolveTypesRejected,
            this.addWithoutOverlapReturnsResolveResult,
            this.addMergeExpandsExistingMarker,
            this.addMergeTouchingMarker,
            this.addMergeChainsOverlappingMarkers,
            this.addOverwriteDeletesOverlappingMarkers,
            this.addOverwriteToMovie,
            this.editMergeAbsorbsOverlappingMarkers,
            this.editMergeIntoFinalCreditsIsFinal,
            this.editOverwriteDeletesOverlappingMarkers,
            this.addFinalOverwriteNotLastFails,
        ];
    }

    className() { return 'SingleMarkerResolveTest'; }

    /**
     * Without a resolve type, adding an overlapping marker still fails, and nothing changes. */
    async addOverlapWithoutResolveTypeFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.addMarkerRaw(Episode.Id, 40000, 50000);
        await TestHelpers.verifyBadRequest(response, 'overlapping add without a resolve type');
        this.#verifyUnchanged();
    }

    /**
     * Without a resolve type, editing a marker to overlap another one still fails, and nothing changes. */
    async editOverlapWithoutResolveTypeFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.editMarkerRaw(Episode.Marker1.Id, 15000, 310000, 'intro', false /*final*/);
        await TestHelpers.verifyBadRequest(response, 'overlapping edit without a resolve type');
        this.#verifyUnchanged();
    }

    /**
     * Explicitly asking to fail on overlap fails the same way. */
    async addOverlapWithFailResolveTypeFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        let response = await this.#addRaw(40000, 50000, 'intro', BulkMarkerResolveType.Fail);
        await TestHelpers.verifyBadRequest(response, 'overlapping add with resolveType=Fail');
        response = await this.#editRaw(Episode.Marker1.Id, 15000, 310000, 'intro', BulkMarkerResolveType.Fail);
        await TestHelpers.verifyBadRequest(response, 'overlapping edit with resolveType=Fail');
        this.#verifyUnchanged();
    }

    /**
     * Resolve types that don't make sense for a single marker, unknown resolve types,
     * and resolve types that aren't integers are all rejected, without changing anything. */
    async invalidResolveTypesRejected() {
        const invalid = [
            BulkMarkerResolveType.DryRun, BulkMarkerResolveType.Ignore, BulkMarkerResolveType.Max + 1, -1, '', 'abc', '2abc', '2.5'];
        for (const resolveType of invalid) {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            let response = await this.#addRaw(40000, 50000, 'intro', resolveType);
            await TestHelpers.verifyBadRequest(response, `add with resolveType=${resolveType}`);

            // Also make sure it's rejected even if there isn't any overlap.
            response = await this.#addRaw(100000, 110000, 'intro', resolveType);
            await TestHelpers.verifyBadRequest(response, `non-overlapping add with resolveType=${resolveType}`);
            response = await this.#editRaw(Episode.Marker1.Id, 15000, 310000, 'intro', resolveType);
            await TestHelpers.verifyBadRequest(response, `edit with resolveType=${resolveType}`);
        }

        this.#verifyUnchanged();
    }

    /**
     * A resolve type doesn't have to be used if there's no overlap, but the result is still a resolve result. */
    async addWithoutOverlapReturnsResolveResult() {
        const result = await this.#add(100000, 110000, 'intro', BulkMarkerResolveType.Merge);
        TestHelpers.verify(result.isAdd && result.deletedMarkers.length === 0,
            `Expected a plain add, found ${JSON.stringify(result)}`);
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 15000, end : 45000 },
            { id : result.marker.id, index : 1, text : 'intro', start : 100000, end : 110000 },
            { id : Episode.Marker2.Id, index : 2, text : 'credits', start : 300000, end : 345000 },
            { id : Episode.Marker3.Id, index : 3, text : 'credits', start : 360000, end : 370000, final : true },
        ]);

        this.#verifyActions([{ op : MarkerOp.Add, id : result.marker.id, start : 100000, end : 110000 }]);
        this.#verifyCache();
    }

    /**
     * Like bulk add, adding a marker that overlaps an existing one with Merge expands the existing marker. */
    async addMergeExpandsExistingMarker() {
        const result = await this.#add(40000, 50000, 'intro', BulkMarkerResolveType.Merge);
        this.#verifyResult(result, false /*isAdd*/, { id : Episode.Marker1.Id, start : 15000, end : 50000 }, []);
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 15000, end : 50000 },
            { id : Episode.Marker2.Id, index : 1, text : 'credits', start : 300000, end : 345000 },
            { id : Episode.Marker3.Id, index : 2, text : 'credits', start : 360000, end : 370000, final : true },
        ]);

        this.#verifyActions([
            { op : MarkerOp.Edit, id : Episode.Marker1.Id, start : 15000, end : 50000, oldStart : 15000, oldEnd : 45000 },
        ]);
        this.#verifyCache();
    }

    /**
     * Markers that only touch overlap, regardless of their types. */
    async addMergeTouchingMarker() {
        const result = await this.#add(345000, 350000, 'commercial', BulkMarkerResolveType.Merge);
        this.#verifyResult(result, false /*isAdd*/, { id : Episode.Marker2.Id, start : 300000, end : 350000 }, []);
        TestHelpers.verify(result.marker.markerType === 'credits',
            `Expected merged marker to keep its type, found ${result.marker.markerType}`);
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 15000, end : 45000 },
            { id : Episode.Marker2.Id, index : 1, text : 'credits', start : 300000, end : 350000 },
            { id : Episode.Marker3.Id, index : 2, text : 'credits', start : 360000, end : 370000, final : true },
        ]);
    }

    /**
     * A merged marker that overlaps additional markers absorbs them too. */
    async addMergeChainsOverlappingMarkers() {
        const result = await this.#add(340000, 365000, 'credits', BulkMarkerResolveType.Merge);
        this.#verifyResult(result, false /*isAdd*/, { id : Episode.Marker2.Id, start : 300000, end : 370000 }, [Episode.Marker3.Id]);
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 15000, end : 45000 },
            { id : Episode.Marker2.Id, index : 1, text : 'credits', start : 300000, end : 370000 },
        ]);

        this.#verifyActions([
            { op : MarkerOp.Edit, id : Episode.Marker2.Id, start : 300000, end : 370000, oldStart : 300000, oldEnd : 345000 },
            { op : MarkerOp.Delete, id : Episode.Marker3.Id, start : 360000, end : 370000 },
        ]);
        this.#verifyCache();
    }

    /**
     * Overwrite deletes all markers that overlap the new marker, but not ones that only overlap each other. */
    async addOverwriteDeletesOverlappingMarkers() {
        const result = await this.#add(40000, 310000, 'commercial', BulkMarkerResolveType.Overwrite);
        this.#verifyResult(result, true /*isAdd*/, { start : 40000, end : 310000 }, [Episode.Marker1.Id, Episode.Marker2.Id]);
        this.#verifyMarkers([
            { id : result.marker.id, index : 0, text : 'commercial', start : 40000, end : 310000 },
            { id : Episode.Marker3.Id, index : 1, text : 'credits', start : 360000, end : 370000, final : true },
        ]);

        this.#verifyActions([
            { op : MarkerOp.Add, id : result.marker.id, start : 40000, end : 310000 },
            { op : MarkerOp.Delete, id : Episode.Marker1.Id, start : 15000, end : 45000 },
            { op : MarkerOp.Delete, id : Episode.Marker2.Id, start : 300000, end : 345000 },
        ]);
        this.#verifyCache();
    }

    /**
     * Resolving overlap works for movies too. */
    async addOverwriteToMovie() {
        const movie = TestBase.DefaultMetadata.Movie2;
        const result = await this.#add(50000, 62000, 'credits', BulkMarkerResolveType.Overwrite, movie.Id, true /*final*/);
        this.#verifyResult(result, true /*isAdd*/, { start : 50000, end : 62000 }, [movie.Marker3.Id, movie.Marker4.Id]);
        this.#verifyMarkers([
            { id : movie.Marker1.Id, index : 0, text : 'intro', start : 10000, end : 30000 },
            { id : movie.Marker2.Id, index : 1, text : 'credits', start : 40000, end : 45000 },
            { id : result.marker.id, index : 2, text : 'credits', start : 50000, end : 62000, final : true },
        ], movie.Id);
    }

    /**
     * Editing a marker with Merge keeps the edited marker, which absorbs the markers it overlaps. */
    async editMergeAbsorbsOverlappingMarkers() {
        const result = await this.#edit(Episode.Marker1.Id, 20000, 305000, 'intro', BulkMarkerResolveType.Merge);
        this.#verifyResult(result, false /*isAdd*/, { id : Episode.Marker1.Id, start : 20000, end : 345000 }, [Episode.Marker2.Id]);
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 20000, end : 345000 },
            { id : Episode.Marker3.Id, index : 1, text : 'credits', start : 360000, end : 370000, final : true },
        ]);

        this.#verifyActions([
            { op : MarkerOp.Edit, id : Episode.Marker1.Id, start : 20000, end : 345000, oldStart : 15000, oldEnd : 45000 },
            { op : MarkerOp.Delete, id : Episode.Marker2.Id, start : 300000, end : 345000 },
        ]);
        this.#verifyCache();
    }

    /**
     * Absorbing final credits into an edited credits marker makes it the final credits marker. */
    async editMergeIntoFinalCreditsIsFinal() {
        const result = await this.#edit(Episode.Marker2.Id, 340000, 362000, 'credits', BulkMarkerResolveType.Merge);
        this.#verifyResult(result, false /*isAdd*/, { id : Episode.Marker2.Id, start : 340000, end : 370000 }, [Episode.Marker3.Id]);
        TestHelpers.verify(result.marker.isFinal, `Expected the merged marker to be final.`);
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 15000, end : 45000 },
            { id : Episode.Marker2.Id, index : 1, text : 'credits', start : 340000, end : 370000, final : true },
        ]);
    }

    /**
     * Editing a marker with Overwrite deletes all other markers it overlaps, and reorders the rest. */
    async editOverwriteDeletesOverlappingMarkers() {
        const result = await this.#edit(Episode.Marker3.Id, 40000, 300000, 'intro', BulkMarkerResolveType.Overwrite);
        this.#verifyResult(result, false /*isAdd*/, { id : Episode.Marker3.Id, start : 40000, end : 300000 },
            [Episode.Marker1.Id, Episode.Marker2.Id]);
        TestHelpers.verify(result.marker.markerType === 'intro' && !result.marker.isFinal,
            `Expected the edited marker to be a non-final intro, found ${JSON.stringify(result.marker)}`);
        this.#verifyMarkers([{ id : Episode.Marker3.Id, index : 0, text : 'intro', start : 40000, end : 300000 }]);

        this.#verifyActions([
            { op : MarkerOp.Edit, id : Episode.Marker3.Id, start : 40000, end : 300000, oldStart : 360000, oldEnd : 370000 },
            { op : MarkerOp.Delete, id : Episode.Marker1.Id, start : 15000, end : 45000 },
            { op : MarkerOp.Delete, id : Episode.Marker2.Id, start : 300000, end : 345000 },
        ]);
        this.#verifyCache();
    }

    /**
     * A new final credits marker must still be the last marker after resolving overlap. */
    async addFinalOverwriteNotLastFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#addRaw(40000, 50000, 'credits', BulkMarkerResolveType.Overwrite, Episode.Id, true /*final*/);
        await TestHelpers.verifyBadRequest(response, 'final credits overwrite that is not the last marker');
        this.#verifyUnchanged();
    }

    /**
     * @param {number} start
     * @param {number} end
     * @param {string} markerType
     * @param {number|string} resolveType
     * @param {number} [metadataId]
     * @param {boolean} [final=false]
     * @returns {Promise<SerializedMarkerResolveResult>} */
    #add(start, end, markerType, resolveType, metadataId=Episode.Id, final=false) {
        return this.#addCore(start, end, markerType, resolveType, metadataId, final, false /*raw*/);
    }

    /** Same as #add, but returns the raw response. */
    #addRaw(start, end, markerType, resolveType, metadataId=Episode.Id, final=false) {
        return this.#addCore(start, end, markerType, resolveType, metadataId, final, true /*raw*/);
    }

    #addCore(start, end, markerType, resolveType, metadataId, final, raw) {
        return this.send(PostCommands.AddMarker,
            { metadataId : metadataId, start : start, end : end, type : markerType, final : final ? 1 : 0, resolveType : resolveType },
            raw);
    }

    /**
     * @param {number} markerId
     * @param {number} start
     * @param {number} end
     * @param {string} markerType
     * @param {number|string} resolveType
     * @returns {Promise<SerializedMarkerResolveResult>} */
    #edit(markerId, start, end, markerType, resolveType) {
        return this.send(PostCommands.EditMarker,
            { id : markerId, start : start, end : end, type : markerType, final : 0, resolveType : resolveType });
    }

    /** Same as #edit, but returns the raw response. */
    #editRaw(markerId, start, end, markerType, resolveType) {
        return this.send(PostCommands.EditMarker,
            { id : markerId, start : start, end : end, type : markerType, final : 0, resolveType : resolveType }, true /*raw*/);
    }

    /**
     * @param {SerializedMarkerResolveResult} result
     * @param {boolean} isAdd
     * @param {{ id?: number, start: number, end: number }} marker
     * @param {number[]} deletedIds */
    #verifyResult(result, isAdd, marker, deletedIds) {
        TestHelpers.checkError(result);
        const json = JSON.stringify(result);
        TestHelpers.verify(result.isAdd === isAdd, `Expected isAdd=${isAdd}, found ${json}`);
        const idMatches = marker.id === undefined || result.marker.id === marker.id;
        TestHelpers.verify(idMatches && result.marker.start === marker.start && result.marker.end === marker.end,
            `Expected resolved marker ${JSON.stringify(marker)}, found ${json}`);
        const actualDeleted = result.deletedMarkers.map(m => m.id).sort((a, b) => a - b);
        TestHelpers.verify(JSON.stringify(actualDeleted) === JSON.stringify(deletedIds),
            `Expected deleted markers ${JSON.stringify(deletedIds)}, found ${json}`);
    }

    /**
     * Verify the markers of the given item in the database.
     * @param {ExpectedMarker[]} expected Markers sorted by start time.
     * @param {number} [metadataId] */
    #verifyMarkers(expected, metadataId=Episode.Id) {
        const actual = this.testDb.all(
            `SELECT id, \`index\`, text, time_offset AS start, end_time_offset AS end, extra_data FROM taggings
             WHERE metadata_item_id=? AND tag_id=1 ORDER BY time_offset;`, [metadataId]);
        const message = `Expected markers ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}`;
        TestHelpers.verify(actual.length === expected.length, message);
        for (let i = 0; i < expected.length; ++i) {
            const [a, e] = [actual[i], expected[i]];
            TestHelpers.verify(a.id === e.id && a.index === e.index && a.text === e.text && a.start === e.start && a.end === e.end,
                message);
            TestHelpers.verify(a.extra_data === ExtraData.get(e.text, !!e.final),
                `Expected marker ${a.id} to have extra_data for final=${!!e.final}, found ${a.extra_data}`);
        }
    }

    /** Verify that the default markers of the test episode haven't changed, and nothing was backed up. */
    #verifyUnchanged() {
        this.#verifyMarkers([
            { id : Episode.Marker1.Id, index : 0, text : 'intro', start : 15000, end : 45000 },
            { id : Episode.Marker2.Id, index : 1, text : 'credits', start : 300000, end : 345000 },
            { id : Episode.Marker3.Id, index : 2, text : 'credits', start : 360000, end : 370000, final : true },
        ]);
        this.#verifyActions([]);
    }

    /**
     * Verify the backup database has exactly the given actions (in any order).
     * @param {{ op: number, id: number, start: number, end: number, oldStart?: number, oldEnd?: number }[]} expected */
    #verifyActions(expected) {
        const toKey = a => `${a.op}:${a.id}:${a.start}-${a.end}:${a.oldStart ?? null}-${a.oldEnd ?? null}`;
        const actual = this.backupDb.all('SELECT op, marker_id, start, end, old_start, old_end FROM actions;')
            .map(a => toKey({ op : a.op, id : a.marker_id, start : a.start, end : a.end, oldStart : a.old_start, oldEnd : a.old_end }))
            .sort();
        const expectedKeys = expected.map(toKey).sort();
        TestHelpers.verify(JSON.stringify(actual) === JSON.stringify(expectedKeys),
            `Expected backup actions ${JSON.stringify(expectedKeys)}, found ${JSON.stringify(actual)}`);
    }

    /** Verify that the marker cache matches what it would be if it was rebuilt from the database. */
    #verifyCache() {
        const show = TestBase.DefaultMetadata.Show3;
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
        TestHelpers.verify(cached === rebuilt, `Expected the marker cache to match the database.\nCached:  ${cached}\nRebuilt: ${rebuilt}`);
    }
}

export default SingleMarkerResolveTest;
