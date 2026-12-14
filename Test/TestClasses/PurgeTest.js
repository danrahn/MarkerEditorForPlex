import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { BackupManager, MarkerOp } from '../../Server/MarkerBackupManager.js';
import { MarkerConflictResolution, MarkerData } from '../../Shared/PlexTypes.js';
import { ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { Config } from '../../Server/Config/MarkerEditorConfig.js';
import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { MarkerCache } from '../../Server/MarkerCacheManager.js';
import { PlexQueries } from '../../Server/PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import TransactionBuilder from '../../Server/TransactionBuilder.js';

/** @typedef {!import('../../Server/MarkerBackupManager').MarkerAction} MarkerAction */

class PurgeTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.purgeCheckEpisodeTest,
            this.allPurgesTvTest,
            this.restorePurgedEpisodeMarkerTest,
            this.ignorePurgedEpisodeMarkerTest,
            this.ignorePurgesWithInvalidReaddedIdTest,
            this.ignorePurgesWithBackupFailureTest,
            this.ignorePurgesWithLargeIdListTest,
            this.ignorePurgesWithInvalidPurgedIdTest,
            this.allPurgesMovieTest,
            this.restorePurgesWithMergeConflictTest,
            this.restorePurgesMergeMultipleIntoOneTest,
            this.restorePurgesMergeSpansMultipleTest,
            this.restorePurgesMergeIdenticalTest,
            this.restorePurgesMergeSameTimingsTest,
            this.restorePurgesWithIgnoreConflictTest,
            this.restorePurgesWithOverwriteConflictTest,
            this.restorePurgesWithInvalidTimestampsTest,
            this.restoreOnlyInvalidPurgesTest,
            this.restorePurgesWithRedeleteTest,
            this.ignorePurgesWithReaddedMarkerTest,
            this.readdedUserCreatedMarkerNotReportedTest,
            this.userAddedMarkerMatchingDeletedPlexMarkerNotReaddedTest,
            this.redeleteThenFailedRestoreUpdatesCacheTest,
            this.failedRedeleteKeepsReaddedMarkerTest,
            this.redeleteWithBackupFailureUpdatesCacheTest,
            this.redeleteRequiresReaddedMarkerTest,
            this.purgeOfEditedMarkerTest,
            this.purgeOfFinalCreditsMarkerPreservesFlagsTest,
            this.allPurgesEmptySectionReturnsEmptyTest,
            this.ignorePurgesOfNonexistentMarkerNoOpTest,
            this.restorePurgeMovieMarkerTest,
            this.newSectionBackupTest,
            this.recordAddsSkipsUnknownSectionTest,
            this.concurrentPurgesFromTwoSectionsTest,
            this.readdedEpisodeSkipsOtherServerActionsTest,
            this.readdedEpisodeInNewSectionTest,
            this.readdedEpisodePurgeTest,
            this.readdedMoviePurgeTest,
            this.readdedItemWithCopyInOtherSectionTest,
            this.deletedEpisodeWithCopyInOtherSectionTest,
            this.deletedMovieWithCopyInOtherSectionTest,
            this.movedShowTest,
            this.restorePurgesOfMovedEpisodeTest,
            this.readdedMarkerOfMovedShowTest,
            this.readdedMarkerOfMovedEpisodeTest,
            this.plexDeletedMarkerFoundWithoutRestartTest,
            this.plexReaddedMarkerFoundWithoutRestartTest,
            this.plexRestoredMarkerNoLongerPurgedTest,
        ];
    }

    className() { return 'PurgeTest'; }

    setupConfig() {
        this.createConfig({
            features : {
                extendedMarkerStats : true,
                previewThumbnails : false,
            }
        });
    }

    /**
     * Ensure purge_check returns tracked markers that were removed directly from the Plex database. */
    async purgeCheckEpisodeTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const season = show.Season1;
        const episode = season.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 12000, 24000);

        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges instanceof Array, `Expected purge_check to return an array.`);
        TestHelpers.verify(purges.length === 1, `Expected 1 purged marker, found ${purges.length}.`);

        const purge = purges[0];
        this.#verifyPurgedAction(purge, purgedMarker.id, episode.Id, 1, 'intro', 12000, 24000, false);
        TestHelpers.verify(purge.season_id === season.Id,
            `Expected purged marker season id to be ${season.Id}, found ${purge.season_id}.`);
        TestHelpers.verify(purge.show_id === show.Id,
            `Expected purged marker show id to be ${show.Id}, found ${purge.show_id}.`);
        TestHelpers.verify(purge.episodeData?.metadataId === episode.Id,
            `Expected purge_check to include episode metadata for ${episode.Id}.`);
        TestHelpers.verify(purge.episodeData?.showName === 'Show1',
            `Expected purge_check episode data to belong to Show1, found ${purge.episodeData?.showName}.`);
    }

    /**
     * Ensure all_purges exposes TV purges through the show/season/episode hierarchy. */
    async allPurgesTvTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const season = show.Season1;
        const episode = season.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 26000, 32000, 'credits', false);

        const purges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        const purge = purges[show.Id]?.[season.Id]?.[episode.Id]?.[purgedMarker.id];
        TestHelpers.verify(purge, `Expected all_purges to include marker ${purgedMarker.id} in the TV hierarchy.`);

        this.#verifyPurgedAction(purge, purgedMarker.id, episode.Id, 1, 'credits', 26000, 32000, false);
        TestHelpers.verify(purge.episodeData?.metadataId === episode.Id,
            `Expected all_purges TV entry to include episode metadata for ${episode.Id}.`);
    }

    /**
     * Ensure restore_purge recreates a missing marker and clears it from subsequent purge queries. */
    async restorePurgedEpisodeMarkerTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const season = show.Season1;
        const episode = season.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 42000, 52000);

        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarker.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        const restoredMarkers = response.newMarkers[episode.Id];
        TestHelpers.verify(restoredMarkers instanceof Array,
            `Expected restore_purge to return newMarkers for ${episode.Id}.`);
        TestHelpers.verify(restoredMarkers.length === 1,
            `Expected restore_purge to restore 1 marker, found ${restoredMarkers.length}.`);
        TestHelpers.verify(Object.keys(response.deletedMarkers).length === 0,
            `Expected restore_purge to avoid deleting existing markers, found ${JSON.stringify(response.deletedMarkers)}.`);
        TestHelpers.verify(Object.keys(response.modifiedMarkers).length === 0,
            `Expected restore_purge to avoid modifying existing markers, found ${JSON.stringify(response.modifiedMarkers)}.`);
        TestHelpers.verify(response.ignoredMarkers === 0,
            `Expected restore_purge to ignore 0 markers, found ${response.ignoredMarkers}.`);

        TestHelpers.validateMarker(restoredMarkers[0], 'intro', episode.Id, season.Id, show.Id,
            42000, 52000, 0, false, this.testDb);

        const restoredAction = this.backupDb.get(
            'SELECT restored_id FROM actions WHERE marker_id=? ORDER BY id DESC LIMIT 1;',
            [purgedMarker.id]);
        TestHelpers.verify(restoredAction.restored_id === restoredMarkers[0].id,
            `Expected restored_id for ${purgedMarker.id} to be ${restoredMarkers[0].id}, found ${restoredAction.restored_id}.`);

        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges.length === 0,
            `Expected restored marker to disappear from purge_check, found ${purges.length} entries.`);
    }

    /**
     * Ensure ignore_purge hides a purged marker without recreating it in the Plex database. */
    async ignorePurgedEpisodeMarkerTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 60000, 68000);

        const result = await this.sendBody(PostCommands.IgnorePurges, {
            purgedIds : [purgedMarker.id],
            readdedIds : [],
            sectionId : 1,
        });
        TestHelpers.verify(result?.success === true,
            `Expected ignore_purge to succeed, found ${JSON.stringify(result)}.`);

        const ignoredAction = this.backupDb.get(
            'SELECT restored_id FROM actions WHERE marker_id=? ORDER BY id DESC LIMIT 1;',
            [purgedMarker.id]);
        TestHelpers.verify(ignoredAction.restored_id === -1,
            `Expected ignored purge ${purgedMarker.id} to be marked with restored_id=-1, found ${ignoredAction.restored_id}.`);

        const purgeCheck = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purgeCheck.length === 0,
            `Expected ignored marker to disappear from purge_check, found ${purgeCheck.length} entries.`);

        const allPurges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        TestHelpers.verify(Object.keys(allPurges).length === 0,
            `Expected ignore_purge to clear the TV section purge cache, found ${JSON.stringify(allPurges)}.`);
    }

    /**
     * An invalid re-added marker id should reject the whole ignore_purge request without ignoring any purged markers. */
    async ignorePurgesWithInvalidReaddedIdTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 60000, 68000);

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.IgnorePurges, {
                purgedIds : [purgedMarker.id],
                readdedIds : 'notANumber',
                sectionId : 1,
            }, true /*raw*/);
            await TestHelpers.verifyBadRequest(response, 'ignore_purge with an invalid re-added marker id');
        }

        await this.#verifyNotIgnored(purgedMarker.id, episode.Id);
    }

    /**
     * ignore_purge should handle thousands of ids at once, which would exceed Node's request-line limit
     * if they were sent as URL parameters. */
    async ignorePurgesWithLargeIdListTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 60000, 68000);
        const purgedIds = [purgedMarker.id];
        for (let i = 0; i < 3000; ++i) {
            purgedIds.push(9000000 + i);
        }

        const result = await this.sendBody(PostCommands.IgnorePurges, {
            purgedIds : purgedIds,
            readdedIds : [],
            sectionId : 1,
        });
        TestHelpers.verify(result?.success === true,
            `Expected ignore_purge with ${purgedIds.length} ids to succeed, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(this.#restoredId(purgedMarker.id) === -1,
            `Expected purged marker ${purgedMarker.id} to be ignored, found restored_id=${this.#restoredId(purgedMarker.id)}.`);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
    }

    /**
     * A non-integer purged marker id should reject the whole ignore_purge request with a 400. */
    async ignorePurgesWithInvalidPurgedIdTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 60000, 68000);

        for (const purgedIds of [`${purgedMarker.id},abc`, `${purgedMarker.id},`, `abc,${purgedMarker.id}`]) {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.sendBody(PostCommands.IgnorePurges, {
                purgedIds : purgedIds,
                readdedIds : [],
                sectionId : 1,
            }, true /*raw*/);
            await TestHelpers.verifyBadRequest(response, `ignore_purge with purgedIds='${purgedIds}'`);
        }

        await this.#verifyNotIgnored(purgedMarker.id, episode.Id);
    }

    /**
     * If ignoring re-added markers fails, the purged markers in the same request shouldn't be ignored either. */
    async ignorePurgesWithBackupFailureTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 60000, 68000);
        const ignore = raw => this.sendBody(PostCommands.IgnorePurges, {
            purgedIds : [purgedMarker.id],
            readdedIds : [9999999],
            sectionId : 1,
        }, raw);

        const { exec } = TransactionBuilder.prototype;
        TransactionBuilder.prototype.exec = function() {
            if (this.toString().includes('restored_id=-2')) {
                throw new Error('SQLITE_BUSY: database is locked');
            }

            return exec.call(this);
        };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            await TestHelpers.verifyError(await ignore(true /*raw*/), 500, 'ignore_purge with a backup database failure');
        } finally {
            TransactionBuilder.prototype.exec = exec; // eslint-disable-line require-atomic-updates
        }

        await this.#verifyNotIgnored(purgedMarker.id, episode.Id);

        const result = await ignore(false /*raw*/);
        TestHelpers.verify(result?.success === true, `Expected ignore_purge retry to succeed, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(this.#restoredId(purgedMarker.id) === -1,
            `Expected purged marker ${purgedMarker.id} to be ignored, found restored_id=${this.#restoredId(purgedMarker.id)}.`);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
    }

    /**
     * Verify that the given purged marker hasn't been ignored, and is still reported as purged.
     * @param {number} markerId
     * @param {number} episodeId */
    async #verifyNotIgnored(markerId, episodeId) {
        TestHelpers.verify(this.#restoredId(markerId) === null,
            `Expected purged marker ${markerId} to not be ignored, found restored_id=${this.#restoredId(markerId)}.`);

        const purgeCheck = await this.send(PostCommands.PurgeCheck, { id : episodeId });
        TestHelpers.verify(purgeCheck.length === 1 && purgeCheck[0].marker_id === markerId,
            `Expected marker ${markerId} to still be reported by purge_check, found ${JSON.stringify(purgeCheck)}.`);

        const allPurges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        const ids = Object.values(allPurges).flatMap(show => Object.values(show)).flatMap(season => Object.values(season))
            .flatMap(ep => Object.values(ep)).map(action => action.marker_id);
        TestHelpers.verify(ids.length === 1 && ids[0] === markerId,
            `Expected marker ${markerId} to still be in all_purges, found ${JSON.stringify(allPurges)}.`);
    }

    /**
     * Ensure all_purges uses the flattened movie hierarchy and attaches movie metadata. */
    async allPurgesMovieTest() {
        const movie = TestBase.DefaultMetadata.Movie1;
        const purgedMarker = await this.#createPurgedMarker(movie.Id, 15000, 25000);

        const purges = await this.send(PostCommands.AllPurges, { sectionId : 2 });
        const purge = purges[movie.Id]?.[purgedMarker.id];
        TestHelpers.verify(purge, `Expected all_purges to include marker ${purgedMarker.id} in the movie hierarchy.`);

        this.#verifyPurgedAction(purge, purgedMarker.id, movie.Id, 2, 'intro', 15000, 25000, false);
        TestHelpers.verify(purge.season_id === -1,
            `Expected movie purge season id to be -1, found ${purge.season_id}.`);
        TestHelpers.verify(purge.show_id === -1,
            `Expected movie purge show id to be -1, found ${purge.show_id}.`);
        TestHelpers.verify(purge.movieData?.metadataId === movie.Id,
            `Expected all_purges movie entry to include movie metadata for ${movie.Id}.`);
        TestHelpers.verify(purge.movieData?.title === 'Movie1',
            `Expected movie purge data to belong to Movie1, found ${purge.movieData?.title}.`);
    }

    /**
     * Restore a purged marker with MarkerConflictResolution.Merge when an existing marker overlaps:
     * the existing marker should be expanded in place to span both ranges, keeping its id. */
    async restorePurgesWithMergeConflictTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purged = [await this.#createPurgedMarker(episode.Id, 10000, 30000)];
        const existing = [await this.addMarker(episode.Id, 25000, 50000, 'intro')];

        await this.#verifyMergeRestore(episode.Id, purged, existing, 10000, 50000);
    }

    /**
     * Restoring multiple purged markers that overlap the same existing marker shouldn't drop any of them. */
    async restorePurgesMergeMultipleIntoOneTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purged = [
            await this.#createPurgedMarker(episode.Id, 10000, 22000),
            await this.#createPurgedMarker(episode.Id, 28000, 40000)];
        const existing = [await this.addMarker(episode.Id, 20000, 30000)];

        await this.#verifyMergeRestore(episode.Id, purged, existing, 10000, 40000);
    }

    /**
     * Restoring a purged marker that overlaps multiple existing markers should result in a single marker. */
    async restorePurgesMergeSpansMultipleTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purged = [await this.#createPurgedMarker(episode.Id, 5000, 25000)];
        const existing = [
            await this.addMarker(episode.Id, 0, 10000),
            await this.addMarker(episode.Id, 20000, 30000)];

        await this.#verifyMergeRestore(episode.Id, purged, existing, 0, 30000);
    }

    /**
     * If a purged marker is identical to an existing marker, but that existing marker is merged with
     * something else, the purged marker should be ignored instead of restored by a marker that has changed. */
    async restorePurgesMergeIdenticalTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purged = [
            await this.#createPurgedMarker(episode.Id, 10000, 20000),
            await this.#createPurgedMarker(episode.Id, 30000, 50000)];

        // Plex can create markers that overlap each other
        const existing = [[10000, 20000], [18000, 40000]].map(([start, end], index) => {
            this.testDb.run(`INSERT INTO taggings
                (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
                VALUES (?, 1, ?, 'intro', ?, ?, '', (strftime('%s','now')), 'pv%3Aversion=5');`, [episode.Id, index, start, end]);
            return { id : this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id, start : start, end : end };
        });

        await this.send(PostCommands.ServerReload);
        await this.#verifyMergeRestore(episode.Id, purged, existing, 10000, 50000);
    }

    /**
     * If merging purged markers with each other makes one identical to another one that's part of
     * the merge, make sure we still keep track of what the newly added marker restored. */
    async restorePurgesMergeSameTimingsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purged = [
            await this.#createPurgedMarker(episode.Id, 10000, 30000),
            await this.#createPurgedMarker(episode.Id, 10000, 20000)];

        const response = await this.#restorePurges(purged.map(m => m.id), 1, [], false, MarkerConflictResolution.Merge);
        const newMarkers = response.newMarkers[episode.Id];
        TestHelpers.verify(newMarkers?.length === 1 && newMarkers[0].start === 10000 && newMarkers[0].end === 30000,
            `Expected a single new marker from 10000 to 30000, found ${JSON.stringify(newMarkers)}`);

        const restoredIds = purged.map(m => this.#restoredId(m.id)).sort((a, b) => a - b);
        TestHelpers.verify(restoredIds[0] === -1 && restoredIds[1] === newMarkers[0].id,
            `Expected one ignored marker and one restored by ${newMarkers[0].id}, found ${restoredIds}`);

        await this.#verifyNoPurges(1, episode.Id);
        await this.send(PostCommands.ServerReload);
        await this.#verifyNoPurges(1, episode.Id);
    }

    /**
     * Restore the given purged markers, and verify that everything is merged into the first existing
     * marker, and that the response, databases, and caches agree about what changed.
     * @param {number} episodeId
     * @param {{ id: number }[]} purged
     * @param {{ id: number, start: number, end: number }[]} existing
     * @param {number} start Expected start of the merged marker.
     * @param {number} end Expected end of the merged marker. */
    async #verifyMergeRestore(episodeId, purged, existing, start, end) {
        const verifyEqual = (actual, expected, message) => {
            actual = JSON.stringify(actual);
            expected = JSON.stringify(expected);
            TestHelpers.verify(actual === expected, `Expected ${message} to be ${expected}, found ${actual}`);
        };

        const [first, ...rest] = existing;
        const response = await this.#restorePurges(purged.map(m => m.id), 1, [], false, MarkerConflictResolution.Merge);
        const responseMarkers = map => (map[episodeId] ?? []).map(m => [m.id, m.start, m.end]);
        verifyEqual(responseMarkers(response.newMarkers), [], 'new markers');
        verifyEqual(responseMarkers(response.modifiedMarkers), [[first.id, start, end]], 'modified markers');
        verifyEqual(responseMarkers(response.deletedMarkers), rest.map(m => [m.id, m.start, m.end]), 'deleted markers');
        verifyEqual(response.ignoredMarkers, purged.length, 'ignored markers');

        const markers = this.testDb.all(
            'SELECT id, `index`, text, time_offset, end_time_offset FROM taggings WHERE metadata_item_id=? AND tag_id=1;',
            [episodeId]);
        verifyEqual(markers.map(m => Object.values(m)), [[first.id, 0, 'intro', start, end]], 'markers after merge');

        const latestAction = id => Object.values(this.backupDb.get(
            'SELECT op, start, end, old_start, old_end FROM actions WHERE marker_id=? ORDER BY id DESC LIMIT 1;', [id]));
        verifyEqual(latestAction(first.id), [2 /*Edit*/, start, end, first.start, first.end], 'action for the merged marker');
        for (const marker of rest) {
            verifyEqual(latestAction(marker.id), [3 /*Delete*/, marker.start, marker.end, null, null], 'action for a deleted marker');
        }

        for (const marker of purged) {
            verifyEqual(this.#restoredId(marker.id), -1, `restored_id of marker ${marker.id}`);
        }

        // Nothing should change after rebuilding our caches from scratch
        await this.#verifyNoPurges(1, episodeId);
        const stats = await this.send(PostCommands.GetStats, { id : 1 });
        await this.send(PostCommands.ServerReload);
        await this.#verifyNoPurges(1, episodeId);
        verifyEqual(stats, await this.send(PostCommands.GetStats, { id : 1 }), 'marker stats');
    }

    /**
     * Retrieve what the given purged marker was restored by.
     * @param {number} markerId
     * @returns {number} */
    #restoredId(markerId) {
        return this.backupDb.get('SELECT restored_id FROM actions WHERE marker_id=? ORDER BY id DESC LIMIT 1;', [markerId]).restored_id;
    }

    /**
     * A purged marker whose backed up timestamps aren't numbers can't be restored. It should be reported
     * and persisted as ignored, without preventing other markers from being restored. */
    async restorePurgesWithInvalidTimestampsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const valid = await this.#createPurgedMarker(episode.Id, 10000, 20000);
        const invalid = await this.#createInvalidPurgedMarker(episode.Id);

        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [valid.id, invalid.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        TestHelpers.verify(response.newMarkers[episode.Id]?.length === 1,
            `Expected 1 restored marker, found ${JSON.stringify(response.newMarkers)}.`);
        await this.#verifyInvalidPurgeIgnored(response, invalid.id, episode.Id);
    }

    /**
     * Restoring only purged markers with invalid timestamps is a successful restore that ignores all of them. */
    async restoreOnlyInvalidPurgesTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const invalid = await this.#createInvalidPurgedMarker(episode.Id);

        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [invalid.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        TestHelpers.verify(Object.keys(response.newMarkers).length === 0,
            `Expected no restored markers, found ${JSON.stringify(response.newMarkers)}.`);
        await this.#verifyInvalidPurgeIgnored(response, invalid.id, episode.Id);
    }

    /**
     * Create a purged marker whose backed up start and end timestamps aren't numbers.
     * @param {number} metadataId */
    async #createInvalidPurgedMarker(metadataId) {
        const marker = await this.addMarker(metadataId, 40000, 50000);
        this.backupDb.run(`UPDATE actions SET start='notANumber', end='alsoNotANumber' WHERE marker_id=?;`, [marker.id]);
        this.testDb.run(`DELETE FROM taggings WHERE id=${marker.id};`);
        await this.send(PostCommands.ServerReload);
        return marker;
    }

    /**
     * Verify that the given purged marker with invalid timestamps was ignored by a restore.
     * @param {any} response The restore_purge response.
     * @param {number} markerId
     * @param {number} metadataId */
    async #verifyInvalidPurgeIgnored(response, markerId, metadataId) {
        TestHelpers.verify(response.ignoredMarkers === 1,
            `Expected 1 ignored marker (invalid timestamps), found ${response.ignoredMarkers}.`);
        TestHelpers.verify(this.#restoredId(markerId) === -1,
            `Expected purged marker ${markerId} to be ignored, found restored_id=${this.#restoredId(markerId)}.`);
        await this.#verifyNoPurges(1, metadataId);
    }

    /**
     * Restore a purged marker with MarkerConflictResolution.Ignore when an existing marker overlaps:
     * the existing marker should remain unchanged and the purged marker should be marked ignored. */
    async restorePurgesWithIgnoreConflictTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 10000, 30000);
        const existing = await this.addMarker(episode.Id, 25000, 50000, 'intro');

        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarker.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Ignore,
        });

        TestHelpers.verify(response.ignoredMarkers === 1,
            `Expected 1 ignored marker (Ignore conflict resolution), found ${response.ignoredMarkers}.`);
        TestHelpers.verify(Object.keys(response.newMarkers).length === 0,
            `Expected no new markers when Ignore conflict resolution is used, found ${JSON.stringify(response.newMarkers)}.`);

        // The existing marker should still be present in the live DB unchanged.
        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const liveMarkers = markerMap[episode.Id] || [];
        const stillExists = liveMarkers.find(m => m.id === existing.id);
        TestHelpers.verify(stillExists && stillExists.start === 25000 && stillExists.end === 50000,
            `Expected existing marker ${existing.id} to remain unchanged after Ignore restore, found ${JSON.stringify(stillExists)}.`);

        // The purged marker should disappear from subsequent purge queries.
        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges.length === 0,
            `Expected ignored purge to clear purge_check, found ${purges.length} entries.`);
    }

    /**
     * Restore a purged marker with MarkerConflictResolution.Overwrite when existing markers overlap:
     * only the overlapping markers should be deleted, and the deletions should be recorded so they can be recovered. */
    async restorePurgesWithOverwriteConflictTest() {
        const verifyEqual = (actual, expected, message) => {
            actual = JSON.stringify(actual);
            expected = JSON.stringify(expected);
            TestHelpers.verify(actual === expected, `Expected ${message} to be ${expected}, found ${actual}`);
        };

        const show = TestBase.DefaultMetadata.Show1;
        const episode = show.Season1.Episode1;
        const purged = await this.#createPurgedMarker(episode.Id, 10000, 30000);
        const before = await this.addMarker(episode.Id, 0, 5000);
        // Overwriting a credits marker makes the restored marker a credits marker as well.
        const overlapping = [
            await this.addMarker(episode.Id, 12000, 15000),
            await this.addMarker(episode.Id, 25000, 50000, 'credits')];
        const after = await this.addMarker(episode.Id, 60000, 70000);

        const response = await this.#restorePurges([purged.id], 1, [], false, MarkerConflictResolution.Overwrite);
        const responseMarkers = map => (map[episode.Id] ?? []).map(m => [m.id, m.start, m.end]).sort((a, b) => a[1] - b[1]);
        const restored = response.newMarkers[episode.Id]?.[0];
        verifyEqual(responseMarkers(response.newMarkers), [[restored?.id, 10000, 30000]], 'new markers');
        verifyEqual(responseMarkers(response.deletedMarkers), overlapping.map(m => [m.id, m.start, m.end]), 'deleted markers');
        verifyEqual(responseMarkers(response.modifiedMarkers), [], 'modified markers');
        verifyEqual(response.ignoredMarkers, 0, 'ignored markers');
        TestHelpers.validateMarker(restored, 'credits', episode.Id, show.Season1.Id, show.Id, 10000, 30000, 1, false, this.testDb);

        const markers = this.testDb.all(
            'SELECT id, `index`, text, time_offset, end_time_offset FROM taggings WHERE metadata_item_id=? AND tag_id=1 ' +
            'ORDER BY time_offset;', [episode.Id]);
        verifyEqual(markers.map(m => Object.values(m)), [
            [before.id, 0, 'intro', 0, 5000],
            [restored.id, 1, 'credits', 10000, 30000],
            [after.id, 2, 'intro', 60000, 70000]], 'markers after overwrite');

        const liveMarkers = (await this.send(PostCommands.Query, { keys : episode.Id }))[episode.Id] ?? [];
        verifyEqual(liveMarkers.map(m => [m.id, m.index, m.start, m.end]).sort((a, b) => a[2] - b[2]),
            markers.map(m => [m.id, m.index, m.time_offset, m.end_time_offset]), 'queried markers');

        const latestAction = id => Object.values(this.backupDb.get(
            'SELECT op, start, end FROM actions WHERE marker_id=? ORDER BY id DESC LIMIT 1;', [id]));
        for (const deleted of overlapping) {
            verifyEqual(latestAction(deleted.id), [MarkerOp.Delete, deleted.start, deleted.end], 'action for an overwritten marker');
        }

        verifyEqual(latestAction(restored.id), [MarkerOp.Restore, 10000, 30000], 'action for the restored marker');
        for (const untouched of [before, after]) {
            verifyEqual(latestAction(untouched.id), [MarkerOp.Add, untouched.start, untouched.end], 'action for an untouched marker');
        }

        verifyEqual(this.#restoredId(purged.id), restored.id, `restored_id of marker ${purged.id}`);

        // Nothing should change after rebuilding our caches from scratch
        await this.#verifyNoPurges(1, episode.Id);
        const stats = await this.send(PostCommands.GetStats, { id : 1 });
        await this.send(PostCommands.ServerReload);
        await this.#verifyNoPurges(1, episode.Id);
        verifyEqual(stats, await this.send(PostCommands.GetStats, { id : 1 }), 'marker stats');
    }

    /**
     * Restore purges with `redeleteIds`: used when Plex regenerated a marker that the user had deleted.
     * The new (regenerated) marker should be deleted before the purge is processed. */
    async restorePurgesWithRedeleteTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;

        // Simulate the lifecycle: Plex creates a marker, user deletes it, Plex regenerates it with a new id.
        const { oldId, newId } = await this.#createReaddedMarker(episode.Id);
        const original = { id : oldId };
        const regenerated = { id : newId };
        await this.#verifyReadded(episode.Id, oldId, newId);

        // Use restorePurges with redeleteIds to clear the regenerated copy and (effectively) confirm the deletion.
        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({
                restoreIds : [],
                redeleteIds : [{ oldId : original.id, newId : regenerated.id }],
            }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        const deletedMarkers = response.deletedMarkers[episode.Id] || [];
        TestHelpers.verify(deletedMarkers.some(m => m.id === regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be in deletedMarkers, found ${JSON.stringify(deletedMarkers)}.`);

        // The regenerated marker should no longer exist in the live DB.
        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const liveMarkers = markerMap[episode.Id] || [];
        TestHelpers.verify(!liveMarkers.some(m => m.id === regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be removed from live DB after redelete.`);
        TestHelpers.verify(!this.testDb.get('SELECT id FROM taggings WHERE id=?;', [regenerated.id]),
            `Expected regenerated marker ${regenerated.id} to be removed from the Plex database after redelete.`);

        // -2 marks the original as handled, so it shouldn't be reported again, even after rebuilding everything.
        TestHelpers.verify(this.#restoredId(original.id) === -2,
            `Expected marker ${original.id} to be marked as re-deleted, found restored_id=${this.#restoredId(original.id)}.`);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
        await this.send(PostCommands.ServerReload);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
    }

    /**
     * Ignoring a re-added marker should keep the marker Plex added back, and stop reporting the original. */
    async ignorePurgesWithReaddedMarkerTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const { oldId, newId } = await this.#createReaddedMarker(episode.Id);
        const purged = await this.#createPurgedMarker(episode.Id, 70000, 80000);
        await this.#verifyReadded(episode.Id, oldId, newId);

        const result = await this.sendBody(PostCommands.IgnorePurges, {
            purgedIds : [purged.id],
            readdedIds : [oldId],
            sectionId : 1,
        });
        TestHelpers.verify(result?.success === true, `Expected ignore_purge to succeed, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(this.#restoredId(oldId) === -2,
            `Expected re-added marker ${oldId} to be ignored with restored_id=-2, found ${this.#restoredId(oldId)}.`);
        TestHelpers.verify(this.#restoredId(purged.id) === -1,
            `Expected purged marker ${purged.id} to be ignored with restored_id=-1, found ${this.#restoredId(purged.id)}.`);

        const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [episode.Id]).map(m => m.id);
        TestHelpers.verify(markers.length === 1 && markers[0] === newId,
            `Expected only the re-added marker ${newId} to remain, found ${JSON.stringify(markers)}.`);

        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
        await this.send(PostCommands.ServerReload);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
    }

    /**
     * Only Plex-generated markers are reported when they're added back after being deleted. A user-created
     * marker that matches a new marker was most likely created again by the user (e.g. via undo or import). */
    async readdedUserCreatedMarkerNotReportedTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const marker = await this.addMarker(episode.Id, 8000, 24000);
        const original = this.testDb.get('SELECT * FROM taggings WHERE id=?;', [marker.id]);
        TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : marker.id }));
        this.testDb.run(`
            INSERT INTO taggings
                (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [original.metadata_item_id, original.tag_id, original.index, original.text,
            original.time_offset, original.end_time_offset, original.created_at, original.extra_data]);
        await this.send(PostCommands.ServerReload);

        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
    }

    /**
     * Markers Plex deletes while we're running should be reported as purged the next time the library is used, without
     * restarting, whether or not it's the newest marker. */
    async plexDeletedMarkerFoundWithoutRestartTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const episode = show.Season1.Episode1;
        const older = await this.addMarker(episode.Id, 10000, 20000);
        const newer = await this.addMarker(episode.Id, 30000, 40000, 'credits');
        await this.#verifyNoPurges(1 /*sectionId*/);

        // Loading the library looks for changes made by Plex.
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [newer.id]);
        await this.send(PostCommands.GetLibrary, { id : 1 });
        let purges = (await this.send(PostCommands.AllPurges, { sectionId : 1 }))[show.Id]?.[show.Season1.Id]?.[episode.Id];
        this.#verifyPurgedAction(purges?.[newer.id], newer.id, episode.Id, 1, 'credits', 30000, 40000, false);
        TestHelpers.verify(Object.keys(purges).length === 1, `Expected 1 purged marker, found ${JSON.stringify(purges)}.`);

        // Deleting an older marker doesn't change the newest marker id. The library doesn't have to be loaded again,
        // since the client doesn't do that when switching back to a library.
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [older.id]);
        purges = (await this.send(PostCommands.AllPurges, { sectionId : 1 }))[show.Id]?.[show.Season1.Id]?.[episode.Id];
        this.#verifyPurgedAction(purges?.[older.id], older.id, episode.Id, 1, 'intro', 10000, 20000, false);
        this.#verifyPurgedAction(purges?.[newer.id], newer.id, episode.Id, 1, 'credits', 30000, 40000, false);
        TestHelpers.verify(!MarkerCache.markerExists(older.id) && !MarkerCache.markerExists(newer.id),
            `Expected markers deleted by Plex to be removed from the marker cache.`);
    }

    /**
     * A marker Plex adds back after the user deleted it should be reported the next time the library is used,
     * without restarting. */
    async plexReaddedMarkerFoundWithoutRestartTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const addPlexMarker = () => {
            this.testDb.run(`
                INSERT INTO taggings
                    (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
                SELECT ?, tag_id, 0, text, 8000, 24000, created_at, extra_data FROM taggings WHERE id=?;`,
            [episode.Id, TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1.Id]);
            return this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;
        };

        const oldId = addPlexMarker();
        await this.send(PostCommands.GetLibrary, { id : 1 });
        TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : oldId }));
        await this.#verifyNoPurges(1 /*sectionId*/);

        const newId = addPlexMarker();
        await this.#verifyReadded(episode.Id, oldId, newId);
    }

    /**
     * A marker the user adds with the same timings as a Plex marker they deleted (by hand, import, or restore) wasn't
     * added back by Plex, so it shouldn't be reported as readded, either right away or after a restart. If the user
     * deletes it again and Plex adds the marker back, that should still be reported. */
    async userAddedMarkerMatchingDeletedPlexMarkerNotReaddedTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const addPlexMarker = () => {
            this.testDb.run(`
                INSERT INTO taggings
                    (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
                SELECT ?, tag_id, 0, text, 8000, 24000, created_at, extra_data FROM taggings WHERE id=?;`,
            [episode.Id, TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1.Id]);
            return this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;
        };

        const oldId = addPlexMarker();
        await this.send(PostCommands.GetLibrary, { id : 1 });
        TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : oldId }));
        await this.#verifyNoPurges(1 /*sectionId*/);

        const userMarker = await this.addMarker(episode.Id, 8000, 24000);
        TestHelpers.verify(userMarker.id !== oldId, `Expected the user's marker to have a new id, found ${userMarker.id}.`);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);

        // The full rebuild on startup should come to the same conclusion.
        await this.send(PostCommands.ServerReload);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);

        // Once the user's marker is gone, a marker Plex adds back is still reported.
        TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : userMarker.id }));
        await this.#verifyNoPurges(1 /*sectionId*/);
        const newId = addPlexMarker();
        await this.#verifyReadded(episode.Id, oldId, newId);
    }

    /**
     * A purged marker that comes back (e.g. a database restored from a backup) should no longer be reported. */
    async plexRestoredMarkerNoLongerPurgedTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const episode = show.Season1.Episode1;
        const marker = await this.addMarker(episode.Id, 10000, 20000);
        await this.addMarker(episode.Id, 30000, 40000);
        const row = this.testDb.get('SELECT * FROM taggings WHERE id=?;', [marker.id]);
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
        const purges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        TestHelpers.verify(purges[show.Id]?.[show.Season1.Id]?.[episode.Id]?.[marker.id],
            `Expected marker ${marker.id} to be purged, found ${JSON.stringify(purges)}.`);

        this.testDb.run(`
            INSERT INTO taggings (id, metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [row.id, row.metadata_item_id, row.tag_id, row.index, row.text,
            row.time_offset, row.end_time_offset, row.created_at, row.extra_data]);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
        TestHelpers.verify(MarkerCache.markerExists(marker.id), `Expected marker ${marker.id} to be cached again.`);
    }

    /**
     * Verify that all_purges reports the given deleted marker as re-added by Plex.
     * @param {number} episodeId
     * @param {number} oldId The marker that was deleted.
     * @param {number} newId The marker Plex added in its place. */
    async #verifyReadded(episodeId, oldId, newId) {
        const show = TestBase.DefaultMetadata.Show1;
        const purges = (await this.send(PostCommands.AllPurges, { sectionId : 1 }))[show.Id]?.[show.Season1.Id]?.[episodeId];
        const action = purges?.[oldId];
        this.#verifyPurgedAction(action, oldId, episodeId, 1, 'intro', 8000, 24000, false);
        TestHelpers.verify(action.readded === true && action.readded_id === newId,
            `Expected ${oldId} to be re-added as ${newId}, found ${action.readded}/${action.readded_id}.`);
    }

    /**
     * If the restore half of a restore_purge request fails after re-deleting markers, the
     * re-deleted markers are already gone from Plex, so they must also be gone from the marker cache. */
    async redeleteThenFailedRestoreUpdatesCacheTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const { oldId, newId } = await this.#createReaddedMarker(episode.Id);
        const original = { id : oldId };
        const regenerated = { id : newId };
        TestHelpers.verify(MarkerCache.markerExists(regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be in the marker cache.`);

        // The restore id doesn't exist in the backup database, so the restore throws after the re-delete.
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.#restorePurges(
                [999999], 1 /*sectionId*/, [{ oldId : original.id, newId : regenerated.id }], true /*raw*/);
            await TestHelpers.verifyBadRequest(response, 'restore of a nonexistent marker');
        }

        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        TestHelpers.verify(!(markerMap[episode.Id] || []).some(m => m.id === regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be removed from live DB after redelete.`);
        TestHelpers.verify(!MarkerCache.markerExists(regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be removed from the marker cache after redelete.`);
    }

    /**
     * If re-deleting a re-added marker fails in the Plex database, the backup database shouldn't
     * claim the re-added marker was dealt with, and trying again should still work. */
    async failedRedeleteKeepsReaddedMarkerTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const { oldId, newId } = await this.#createReaddedMarker(episode.Id);
        const original = { id : oldId };
        const regenerated = { id : newId };
        const redeleteIds = [{ oldId : original.id, newId : regenerated.id }];

        PlexQueries.bulkDelete = () => { throw new Error('SQLITE_BUSY: database is locked'); };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.#restorePurges([], 1 /*sectionId*/, redeleteIds, true /*raw*/);
            await TestHelpers.verifyError(response, 500, 'restore_purge with a Plex database failure');
        } finally {
            delete PlexQueries.bulkDelete;
        }

        TestHelpers.verify(this.#restoredId(original.id) === null,
            `Expected marker ${original.id} to not be marked as re-deleted, found restored_id=${this.#restoredId(original.id)}.`);
        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        TestHelpers.verify((markerMap[episode.Id] || []).some(m => m.id === regenerated.id),
            `Expected regenerated marker ${regenerated.id} to still exist after a failed redelete.`);
        TestHelpers.verify(MarkerCache.markerExists(regenerated.id),
            `Expected regenerated marker ${regenerated.id} to still be in the marker cache after a failed redelete.`);

        const response = await this.#restorePurges([], 1 /*sectionId*/, redeleteIds);
        TestHelpers.verify((response.deletedMarkers[episode.Id] || []).some(m => m.id === regenerated.id),
            `Expected retrying the redelete to delete marker ${regenerated.id}, found ${JSON.stringify(response.deletedMarkers)}.`);
        TestHelpers.verify(this.#restoredId(original.id) === -2,
            `Expected marker ${original.id} to be marked as re-deleted, found restored_id=${this.#restoredId(original.id)}.`);
    }

    /**
     * If re-deleted markers can't be marked as handled in the backup database, they're still gone
     * from Plex, so they must also be gone from the marker cache. */
    async redeleteWithBackupFailureUpdatesCacheTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const { oldId, newId } = await this.#createReaddedMarker(episode.Id);
        const original = { id : oldId };
        const regenerated = { id : newId };

        const { exec } = TransactionBuilder.prototype;
        TransactionBuilder.prototype.exec = function() {
            if (this.toString().includes('restored_id=-2')) {
                throw new Error('SQLITE_BUSY: database is locked');
            }

            return exec.call(this);
        };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.#restorePurges([], 1 /*sectionId*/, [{ oldId : original.id, newId : regenerated.id }]);
            TestHelpers.verify((response.deletedMarkers[episode.Id] || []).some(m => m.id === regenerated.id),
                `Expected regenerated marker ${regenerated.id} to be in deletedMarkers, found ${JSON.stringify(response.deletedMarkers)}.`);
        } finally {
            TransactionBuilder.prototype.exec = exec; // eslint-disable-line require-atomic-updates
        }

        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        TestHelpers.verify(!(markerMap[episode.Id] || []).some(m => m.id === regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be removed from live DB after redelete.`);
        TestHelpers.verify(!MarkerCache.markerExists(regenerated.id),
            `Expected regenerated marker ${regenerated.id} to be removed from the marker cache after redelete.`);
        await this.#verifyNoPurges(1 /*sectionId*/, episode.Id);
    }

    /**
     * Re-deleting should only delete the marker that Plex re-added, not any marker the request asks for,
     * and shouldn't change anything if part of the request is invalid. */
    async redeleteRequiresReaddedMarkerTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const show = TestBase.DefaultMetadata.Show1;
        const { oldId, newId } = await this.#createReaddedMarker(episode.Id);
        const unrelated = await this.addMarker(episode.Id, 50000, 60000);
        const purged = await this.#createPurgedMarker(episode.Id, 70000, 80000);

        const verifyUnchanged = async () => {
            const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [episode.Id]).map(m => m.id);
            TestHelpers.verify(markers.includes(unrelated.id) && markers.includes(newId),
                `Expected markers ${unrelated.id} and ${newId} to still exist, found ${JSON.stringify(markers)}.`);
            TestHelpers.verify(this.#restoredId(oldId) === null && this.#restoredId(purged.id) === null,
                `Expected purged markers to not be handled, found ${this.#restoredId(oldId)}/${this.#restoredId(purged.id)}.`);
            const purges = (await this.send(PostCommands.AllPurges, { sectionId : 1 }))[show.Id]?.[show.Season1.Id]?.[episode.Id];
            TestHelpers.verify(purges?.[oldId]?.readded_id === newId && purges?.[purged.id],
                `Expected ${oldId} and ${purged.id} to still be purged, found ${JSON.stringify(purges)}.`);
        };

        const invalidRequests = [
            [{ oldId : oldId, newId : unrelated.id }], // Not the re-added marker
            [{ oldId : unrelated.id, newId : unrelated.id }], // Not a purged marker
            [{ oldId : purged.id, newId : unrelated.id }], // Purged, but not re-added
            [{ oldId : oldId, newId : newId + 0.5 }], // Not an integer
            [{ oldId, newId }, { oldId : oldId, newId : unrelated.id }], // Valid pair alongside an invalid one
            [{ oldId, newId }, { oldId : purged.id, newId : unrelated.id }],
        ];

        for (const redeleteIds of invalidRequests) {
            {
                using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
                const response = await this.#restorePurges([], 1 /*sectionId*/, redeleteIds, true /*raw*/);
                await TestHelpers.verifyBadRequest(response, `redelete of ${JSON.stringify(redeleteIds)}`);
            }

            await verifyUnchanged();
        }

        const response = await this.#restorePurges([], 1 /*sectionId*/, [{ oldId, newId }]);
        const deleted = (response.deletedMarkers[episode.Id] || []).map(m => m.id);
        TestHelpers.verify(deleted.length === 1 && deleted[0] === newId,
            `Expected only marker ${newId} to be re-deleted, found ${JSON.stringify(deleted)}.`);
        const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [episode.Id]).map(m => m.id);
        TestHelpers.verify(markers.length === 1 && markers[0] === unrelated.id,
            `Expected only marker ${unrelated.id} to remain, found ${JSON.stringify(markers)}.`);
        TestHelpers.verify(this.#restoredId(oldId) === -2,
            `Expected marker ${oldId} to be marked as re-deleted, found restored_id=${this.#restoredId(oldId)}.`);
    }

    /**
     * After editing a marker, deleting it from the live DB should surface its CURRENT (edited) timings
     * in purge_check, not the original add timings. */
    async purgeOfEditedMarkerTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const original = await this.addMarker(episode.Id, 5000, 15000, 'intro');

        // Edit the marker to new timings.
        const newStart = 6000;
        const newEnd = 20000;
        await this.editMarker(original.id, newStart, newEnd, 'intro', false);

        // Now purge it.
        this.testDb.run(`DELETE FROM taggings WHERE id=?;`, [original.id]);
        await this.send(PostCommands.ServerReload);

        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges.length === 1,
            `Expected 1 purged marker after editing then deleting, found ${purges.length}.`);
        const purge = purges[0];
        TestHelpers.verify(purge.start === newStart && purge.end === newEnd,
            `Expected purge to reflect EDITED timings [${newStart},${newEnd}], found [${purge.start},${purge.end}].`);
    }

    /**
     * Purge of a Final Credits marker should preserve the final flag and the credits marker type
     * (extra_data flags must survive the purge → restore round-trip). */
    async purgeOfFinalCreditsMarkerPreservesFlagsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 540000, 600000, 'credits', true /*final*/);

        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges.length === 1,
            `Expected 1 purged marker, found ${purges.length}.`);
        this.#verifyPurgedAction(purges[0], purgedMarker.id, episode.Id, 1, 'credits', 540000, 600000, true /*final*/);

        // Restore and verify the final flag and type are restored too.
        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarker.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        const restored = (response.newMarkers[episode.Id] || [])[0];
        TestHelpers.verify(restored, `Expected a restored marker for episode ${episode.Id}.`);
        TestHelpers.verify(restored.markerType === 'credits',
            `Expected restored markerType='credits', found '${restored.markerType}'.`);
        TestHelpers.verify(restored.isFinal === true,
            `Expected restored isFinal=true, found ${restored.isFinal}.`);
    }

    /**
     * all_purges for a section with no purged markers should return an empty object. */
    async allPurgesEmptySectionReturnsEmptyTest() {
        const purges = await this.send(PostCommands.AllPurges, { sectionId : 2 });
        TestHelpers.verify(typeof purges === 'object',
            `Expected all_purges to return an object, found ${typeof purges}.`);
        TestHelpers.verify(Object.keys(purges).length === 0,
            `Expected all_purges to be empty for section 2 with no purges, found ${Object.keys(purges).length} entries.`);
    }

    /**
     * ignore_purge on an unknown marker id should not crash or corrupt state. */
    async ignorePurgesOfNonexistentMarkerNoOpTest() {
        const result = await this.sendBody(PostCommands.IgnorePurges, {
            purgedIds : [9999999],
            readdedIds : [],
            sectionId : 1,
        });
        TestHelpers.verify(result?.success === true,
            `Expected ignore_purge on a non-existent id to succeed (no-op), found ${JSON.stringify(result)}.`);

        // Subsequent purge queries should still work normally.
        const purges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        TestHelpers.verify(typeof purges === 'object',
            `Expected all_purges to remain queryable after no-op ignore, found ${typeof purges}.`);
    }

    /**
     * Restoring a purged movie marker should re-create it in the movie's section. */
    async restorePurgeMovieMarkerTest() {
        const movie = TestBase.DefaultMetadata.Movie1;
        const purgedMarker = await this.#createPurgedMarker(movie.Id, 5000, 15000);

        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarker.id], redeleteIds : [] }),
            sectionId : 2,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        const restored = response.newMarkers[movie.Id];
        TestHelpers.verify(restored instanceof Array && restored.length === 1,
            `Expected restore to return 1 movie marker, found ${JSON.stringify(restored)}.`);
        TestHelpers.verify(restored[0].start === 5000 && restored[0].end === 15000,
            `Expected restored movie marker timings [5000,15000], found [${restored[0].start},${restored[0].end}].`);

        // Subsequent purge_check should be empty.
        const purges = await this.send(PostCommands.PurgeCheck, { id : movie.Id });
        TestHelpers.verify(purges.length === 0,
            `Expected restored movie marker to clear purge_check, found ${purges.length} entries.`);
    }

    /**
     * Markers in a library that was created after the server started should be backed up, and
     * found/restored if they're lost, without having to restart. */
    async newSectionBackupTest() {
        const movieId = TestBase.DefaultMetadata.Movie1.Id;
        await this.#withNewSection(async sectionId => {
            const { uuid } = this.testDb.get('SELECT uuid FROM library_sections WHERE id=?;', [sectionId]);
            this.testDb.run('UPDATE metadata_items SET library_section_id=? WHERE id=?;', [sectionId, movieId]);
            try {
                const marker = await this.addMarker(movieId, 5000, 15000);
                await this.editMarker(marker.id, 6000, 15000);
                const deleted = await this.addMarker(movieId, 20000, 30000);
                await this.send(PostCommands.DeleteMarker, { id : deleted.id });

                /** @type {MarkerAction[]} */
                const actions = this.backupDb.all('SELECT * FROM actions ORDER BY id;');
                TestHelpers.verify(actions.length === 4,
                    `Expected 4 backup actions for the new library, found ${actions.length}.`);
                for (const action of actions) {
                    TestHelpers.verify(action.section_id === sectionId && action.section_uuid === uuid,
                        `Expected backup action to belong to section ${sectionId} (${uuid}), ` +
                        `found ${action.section_id} (${action.section_uuid}).`);
                }

                this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
                const purges = await this.send(PostCommands.PurgeCheck, { id : movieId });
                TestHelpers.verify(purges.length === 1, `Expected 1 purged marker, found ${purges.length}.`);
                this.#verifyPurgedAction(purges[0], marker.id, movieId, sectionId, 'intro', 6000, 15000, false);

                const response = await this.sendBody(PostCommands.RestorePurges, {
                    restoreInfo : JSON.stringify({ restoreIds : [marker.id], redeleteIds : [] }),
                    sectionId : sectionId,
                    resolveType : MarkerConflictResolution.Overwrite,
                });

                TestHelpers.checkError(response);
                const restored = response.newMarkers[movieId];
                TestHelpers.verify(restored?.length === 1 && restored[0].start === 6000 && restored[0].end === 15000,
                    `Expected restored marker with timings [6000,15000], found ${JSON.stringify(restored)}.`);
            } finally {
                this.testDb.run('UPDATE metadata_items SET library_section_id=2 WHERE id=?;', [movieId]);
            }
        }, 1 /*sectionType*/);
    }

    /**
     * A marker in a library that doesn't exist shouldn't keep the rest of a batch of added markers from being backed up. */
    async recordAddsSkipsUnknownSectionTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const known = await this.addMarker(episodeId, 5000, 15000);
        const unknown = await this.addMarker(episodeId, 20000, 30000);
        const rawMarkers = PlexQueries.getMarkersFromIds([known.id, unknown.id]);
        const knownRaw = rawMarkers.find(m => m.id === known.id);
        const unknownRaw = { ...rawMarkers.find(m => m.id === unknown.id), section_id : 99 };

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            BackupManager.recordAdds([new MarkerData(unknownRaw), new MarkerData(knownRaw)]);
        }

        const addCount = markerId => this.backupDb.get(
            'SELECT COUNT(*) AS count FROM actions WHERE marker_id=? AND op=?;', [markerId, MarkerOp.Add]).count;
        TestHelpers.verify(addCount(known.id) === 2,
            `Expected marker ${known.id} to be backed up again despite an unknown library earlier in the batch, ` +
            `found ${addCount(known.id)} add action(s).`);
        TestHelpers.verify(addCount(unknown.id) === 1,
            `Expected marker ${unknown.id} in an unknown library to not be backed up again, found ${addCount(unknown.id)} add action(s).`);
    }

    /**
     * Purges from two different sections should be tracked independently and resolvable separately. */
    async concurrentPurgesFromTwoSectionsTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const movie = TestBase.DefaultMetadata.Movie1;

        const purgedEp = await this.#createPurgedMarker(episode.Id, 8000, 12000);
        const purgedMv = await this.#createPurgedMarker(movie.Id, 1000, 6000);

        // Verify both sections have their purges independently.
        const tvPurges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        const moviePurges = await this.send(PostCommands.AllPurges, { sectionId : 2 });

        TestHelpers.verify(!!tvPurges[1]?.[2]?.[episode.Id]?.[purgedEp.id],
            `Expected TV purge ${purgedEp.id} to be in section 1's all_purges.`);
        TestHelpers.verify(!!moviePurges[movie.Id]?.[purgedMv.id],
            `Expected movie purge ${purgedMv.id} to be in section 2's all_purges.`);

        // Restoring one should not affect the other.
        await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedEp.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        const tvAfterRestore = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        const movieAfterRestore = await this.send(PostCommands.AllPurges, { sectionId : 2 });
        TestHelpers.verify(Object.keys(tvAfterRestore).length === 0,
            `Expected TV purges to be cleared after restore, found ${Object.keys(tvAfterRestore).length} entries.`);
        TestHelpers.verify(!!movieAfterRestore[movie.Id]?.[purgedMv.id],
            `Expected movie purge ${purgedMv.id} to remain after restoring an unrelated TV purge.`);
    }

    /**
     * Ensure that updating actions after an episode is deleted and re-added doesn't change another
     * server's actions, even if they're for the same marker id. */
    async readdedEpisodeSkipsOtherServerActionsTest() {
        await this.#verifyReaddedEpisode(1 /*newSectionId*/);
    }

    /**
     * Same as above, but the episode is re-added to a different library on the same server. The original
     * actions still belong to the old library, so they shouldn't be updated. */
    async readdedEpisodeInNewSectionTest() {
        await this.#withNewSection(sectionId => this.#verifyReaddedEpisode(sectionId));
    }

    /**
     * Ensure the purged markers of a deleted and re-added episode are reported without having to reload again. */
    async readdedEpisodePurgeTest() {
        const readded = { show_id : 500, season_id : 501, parent_id : 502 };
        await this.#verifyReaddedPurges(TestBase.DefaultMetadata.Show1.Season1.Episode3.Id, 1 /*sectionId*/, readded);
    }

    /**
     * Same as above, but for a movie. */
    async readdedMoviePurgeTest() {
        const readded = { show_id : -1, season_id : -1, parent_id : 502 };
        await this.#verifyReaddedPurges(TestBase.DefaultMetadata.Movie1.Id, 2 /*sectionId*/, readded);
    }

    /**
     * Ensure the purged markers of a deleted and re-added item aren't associated with a copy of the same
     * item in a different library. */
    async readdedItemWithCopyInOtherSectionTest() {
        // Lower ids than the re-added items, so they're the first ones found when searching for the guid.
        const showCopy = { show_id : 400, season_id : 401, parent_id : 402 };
        const movieCopy = { show_id : -1, season_id : -1, parent_id : 403 };
        const getGuid = id => this.testDb.get('SELECT guid FROM metadata_items WHERE id=?;', [id]).guid;
        const verifyCopy = async (sectionId, copyId) => {
            const purges = await this.send(PostCommands.AllPurges, { sectionId });
            TestHelpers.verify(Object.keys(purges).length === 0,
                `Expected no purges in the other library, found ${JSON.stringify(purges)}.`);
            const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [copyId]);
            TestHelpers.verify(markers.length === 0,
                `Expected no markers to be added to the other library, found ${markers.length}.`);
        };

        await this.#withNewSection(async sectionId => {
            const episode = TestBase.DefaultMetadata.Show1.Season1.Episode3;
            this.#insertShowAndSeason(showCopy, sectionId);
            this.#insertItem(showCopy.parent_id, sectionId, 4, showCopy.season_id, 'Episode3', 3, getGuid(episode.Id));
            try {
                await this.#verifyReaddedPurges(episode.Id, 1 /*sectionId*/, { show_id : 500, season_id : 501, parent_id : 502 });
                await verifyCopy(sectionId, showCopy.parent_id);
            } finally {
                this.#deleteItems(showCopy);
            }
        });

        await this.#withNewSection(async sectionId => {
            const movie = TestBase.DefaultMetadata.Movie1;
            this.#insertItem(movieCopy.parent_id, sectionId, 1, null, 'Movie1', 1, getGuid(movie.Id));
            try {
                await this.#verifyReaddedPurges(movie.Id, 2 /*sectionId*/, { show_id : -1, season_id : -1, parent_id : 503 });
                await verifyCopy(sectionId, movieCopy.parent_id);
            } finally {
                this.#deleteItems(movieCopy);
            }
        }, 1 /*sectionType*/);
    }

    /**
     * Ensure the purged markers of an episode that only exists in a different library aren't associated with it. */
    async deletedEpisodeWithCopyInOtherSectionTest() {
        const show = TestBase.DefaultMetadata.Show1;
        await this.#verifyDeletedItemWithCopy(
            1 /*sectionId*/,
            { show_id : show.Id, season_id : show.Season1.Id, parent_id : show.Season1.Episode3.Id },
            { show_id : 400, season_id : 401, parent_id : 402 },
            { show_id : 500, season_id : 501, parent_id : 502 });
    }

    /**
     * Same as above, but for a movie. */
    async deletedMovieWithCopyInOtherSectionTest() {
        await this.#verifyDeletedItemWithCopy(
            2 /*sectionId*/,
            { show_id : -1, season_id : -1, parent_id : TestBase.DefaultMetadata.Movie1.Id },
            { show_id : -1, season_id : -1, parent_id : 402 },
            { show_id : -1, season_id : -1, parent_id : 502 });
    }

    /**
     * Ensure markers are handled correctly if a show is moved to a different library, but its metadata ids don't change. */
    async movedShowTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const season = show.Season1;
        const episode1 = season.Episode1; // Shares its guid with Show1_1's episode, which isn't moved.
        const episode3 = season.Episode3;
        const { uuid } = this.testDb.get('SELECT uuid FROM library_sections WHERE id=1;');
        const originalIds = { show_id : show.Id, season_id : season.Id, parent_id : episode1.Id };

        const existing = await this.addMarker(episode1.Id, 5000, 15000);
        await this.editMarker(existing.id, 6000, 16000);
        // Modified dates are ignored if they're the same as the create date.
        this.testDb.run('UPDATE taggings SET created_at=created_at-100 WHERE id=?;', [existing.id]);
        const lost = await this.addMarker(episode3.Id, 5000, 15000);
        const lostNoGuid = await this.addMarker(episode3.Id, 20000, 30000);
        this.testDb.run('DELETE FROM taggings WHERE id IN (?, ?);', [lost.id, lostNoGuid.id]);
        TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : season.Episode2.Marker1.Id }));

        await this.#withNewSection(async sectionId => {
            const verifyNoPurges = async () => {
                await this.#verifyNoPurges(1);
                await this.#verifyNoPurges(sectionId, show.Id);
            };

            this.testDb.run('UPDATE metadata_items SET library_section_id=? WHERE id BETWEEN 1 AND 7;', [sectionId]);
            try {
                await this.send(PostCommands.ServerReload);
                // Disabled if we fail to find purged markers.
                TestHelpers.verify(Config.extendedMarkerStats(), 'Expected extended marker stats to still be available.');
                await verifyNoPurges();

                // Existing markers are unaffected.
                this.#verifyActionIds(existing.id, uuid, 2, originalIds);
                const marker = (await this.send(PostCommands.Query, { keys : episode1.Id }))[episode1.Id][0];
                TestHelpers.verify(marker?.id === existing.id && marker.createdByUser && marker.modifiedDate,
                    `Expected marker ${existing.id} to be user created and modified, found ${JSON.stringify(marker)}.`);

                // Don't permanently ignore markers without a guid if the item exists in another library. A full reload
                // ignores all missing markers without a guid, so only rebuild purges.
                this.backupDb.run('UPDATE actions SET parent_guid=NULL WHERE marker_id=?;', [lostNoGuid.id]);
                await waitForServerEvent(ServerEvents.RebuildPurgedCache);
                await verifyNoPurges();
                const { restored_id } = this.backupDb.get('SELECT restored_id FROM actions WHERE marker_id=?;', [lostNoGuid.id]);
                TestHelpers.verify(restored_id === null, `Expected marker without a guid to not be ignored, found ${restored_id}.`);

                // New changes should be associated with the new library.
                const newLost = await this.#createPurgedMarker(episode3.Id, 40000, 50000);
                await this.#verifyNoPurges(1);
                const purges = await this.send(PostCommands.AllPurges, { sectionId });
                this.#verifyPurgedAction(purges[show.Id]?.[season.Id]?.[episode3.Id]?.[newLost.id],
                    newLost.id, episode3.Id, sectionId, 'intro', 40000, 50000, false);
                const restored = await this.#restorePurges([newLost.id], sectionId);
                TestHelpers.checkError(restored);
                TestHelpers.verify(restored.newMarkers[episode3.Id]?.length === 1,
                    `Expected marker to be restored to ${episode3.Id}, found ${JSON.stringify(restored)}.`);
                await verifyNoPurges();
            } finally {
                this.testDb.run('UPDATE metadata_items SET library_section_id=1 WHERE id BETWEEN 1 AND 7;');
            }
        });
    }

    /**
     * Ensure we don't restore (or re-delete) markers if their episode was moved to a different library after we looked for purges. */
    async restorePurgesOfMovedEpisodeTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode3;
        const show = TestBase.DefaultMetadata.Show2;
        const season = show.Season1;
        const moved = season.Episode1;
        const newParents = { show_id : 500, season_id : 501, parent_id : 502 };

        const purged = await this.#createPurgedMarker(episode.Id, 5000, 15000);
        const movedPurged = await this.#createPurgedMarker(moved.Id, 5000, 15000);
        const readdedIds = await this.#createReaddedMarker(moved.Id);
        const existing = { id : readdedIds.newId };
        const readded = [readdedIds];
        const purges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
        TestHelpers.verify(purges[show.Id]?.[season.Id]?.[moved.Id]?.[movedPurged.id],
            `Expected ${movedPurged.id} to be purged, found ${JSON.stringify(purges)}.`);

        await this.#withNewSection(async sectionId => {
            this.#insertShowAndSeason(newParents, sectionId);
            this.testDb.run('UPDATE metadata_items SET library_section_id=?, parent_id=? WHERE id=?;',
                [sectionId, newParents.season_id, moved.Id]);
            try {
                const verifyUnchanged = () => {
                    const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [moved.Id]);
                    TestHelpers.verify(markers.length === 1 && markers[0].id === existing.id,
                        `Expected the moved episode's markers to not change, found ${JSON.stringify(markers)}.`);
                    const { restored_id } = this.backupDb.get('SELECT restored_id FROM actions WHERE marker_id=?;', [movedPurged.id]);
                    TestHelpers.verify(restored_id === null, `Expected purged marker to not be handled, found ${restored_id}.`);
                };

                const showPurges = await this.send(PostCommands.PurgeCheck, { id : show.Id });
                TestHelpers.verify(showPurges.length === 0, `Expected no purges, found ${JSON.stringify(showPurges)}.`);

                for (const [restoreIds, redeleteIds] of [[[movedPurged.id], []], [[], readded], [[movedPurged.id], readded]]) {
                    await this.#verifyRestoreRejected(restoreIds, 1, redeleteIds);
                    verifyUnchanged();
                }

                // Other markers should still be restored.
                const response = await this.#restorePurges([movedPurged.id, purged.id], 1, readded);
                TestHelpers.checkError(response);
                const restored = response.newMarkers[episode.Id];
                TestHelpers.verify(Object.keys(response.newMarkers).length === 1 && restored?.length === 1,
                    `Expected a single restored marker for ${episode.Id}, found ${JSON.stringify(response.newMarkers)}.`);
                TestHelpers.verify(Object.keys(response.deletedMarkers).length === 0,
                    `Expected no deleted markers, found ${JSON.stringify(response.deletedMarkers)}.`);
                verifyUnchanged();
            } finally {
                this.testDb.run('UPDATE metadata_items SET library_section_id=1, parent_id=? WHERE id=?;', [season.Id, moved.Id]);
                this.#deleteItems(newParents);
            }
        });
    }

    /**
     * Add a marker to an item that is then deleted from its library, while a different library has a copy of it. Ensure the
     * copy is never changed, and that the marker can still be restored if the item is re-added to its original library.
     * @param {number} sectionId The original section id.
     * @param {{ show_id: number, season_id: number, parent_id: number }} original The ids of the original item.
     * @param {{ show_id: number, season_id: number, parent_id: number }} copy The ids of the copy to create.
     * @param {{ show_id: number, season_id: number, parent_id: number }} readded The ids of the item added back to the original library. */
    async #verifyDeletedItemWithCopy(sectionId, original, copy, readded) {
        const isMovie = original.show_id === -1;
        const { uuid, section_type } = this.testDb.get('SELECT uuid, section_type FROM library_sections WHERE id=?;', [sectionId]);
        const { guid } = this.testDb.get('SELECT guid FROM metadata_items WHERE id=?;', [original.parent_id]);

        const lost = await this.addMarker(original.parent_id, 5000, 15000);
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [lost.id]);

        await this.#withNewSection(copySectionId => this.#withReaddedItem(original.parent_id, copySectionId, copy, async () => {
            // Overlaps with the purged marker, so restoring it to the wrong item would overwrite this marker.
            const copyMarker = await this.addMarker(copy.parent_id, 10000, 20000);
            TestHelpers.checkError(copyMarker);
            const verifyCopy = () => {
                const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [copy.parent_id]);
                TestHelpers.verify(markers.length === 1 && markers[0].id === copyMarker.id,
                    `Expected the copy's markers to not change, found ${JSON.stringify(markers)}.`);
            };

            const verifyNotOffered = async (expectedIds) => {
                await this.send(PostCommands.ServerReload);
                this.#verifyActionIds(lost.id, uuid, 1, expectedIds);
                await this.#verifyNoPurges(sectionId);
                await this.#verifyNoPurges(copySectionId, copy.parent_id);
                await this.#verifyRestoreRejected([lost.id], sectionId);
                verifyCopy();
            };

            await verifyNotOffered(original);

            // Previous versions updated the actions to point to the copy.
            this.backupDb.run('UPDATE actions SET show_id=?, season_id=?, parent_id=? WHERE marker_id=? AND section_uuid=?;',
                [copy.show_id, copy.season_id, copy.parent_id, lost.id, uuid]);
            await verifyNotOffered(copy);

            // Markers should be available again if the item is added back to the original library.
            if (!isMovie) {
                this.#insertShowAndSeason(readded, sectionId);
            }

            this.#insertItem(readded.parent_id, sectionId, isMovie ? 1 : 4, isMovie ? null : readded.season_id, 'Readded', 3, guid);
            this.testDb.run('INSERT INTO media_items (metadata_item_id, duration) VALUES (?, 600000);', [readded.parent_id]);
            try {
                await this.send(PostCommands.ServerReload);
                this.#verifyActionIds(lost.id, uuid, 1, readded);
                await this.#verifyNoPurges(copySectionId, copy.parent_id);
                const purges = await this.send(PostCommands.AllPurges, { sectionId });
                const items = isMovie ? purges : purges[readded.show_id]?.[readded.season_id];
                this.#verifyPurgedAction(items?.[readded.parent_id]?.[lost.id],
                    lost.id, readded.parent_id, sectionId, 'intro', lost.start, lost.end, false);

                const response = await this.#restorePurges([lost.id], sectionId);
                TestHelpers.checkError(response);
                TestHelpers.verify(response.newMarkers[readded.parent_id]?.length === 1,
                    `Expected marker to be restored to ${readded.parent_id}, found ${JSON.stringify(response)}.`);
                await this.#verifyNoPurges(sectionId, readded.parent_id);
                verifyCopy();
            } finally {
                this.testDb.run('DELETE FROM media_items WHERE metadata_item_id=?;', [readded.parent_id]);
                this.#deleteItems(readded);
            }
        }), section_type);
    }

    /**
     * Add and edit a marker, then delete its episode and re-add it (i.e. the same guid, but a new metadata id), making
     * sure that only this server's actions are updated to point to the new episode, and only if it's in the same library.
     * @param {number} newSectionId The library section to add the new episode to. */
    async #verifyReaddedEpisode(newSectionId) {
        const show = TestBase.DefaultMetadata.Show1;
        const season = show.Season1;
        const episode = season.Episode3; // Episodes 1 and 2 share their guid with other items.
        const readded = { show_id : 500, season_id : 501, parent_id : 502 };
        const foreign = { show_id : 7600001, season_id : 7600002, parent_id : 7600003 };
        const foreignUuid = 'foreign-server-uuid';

        // Edit the marker so that there are multiple actions that need to be updated.
        const marker = await this.addMarker(episode.Id, 5000, 15000);
        await this.editMarker(marker.id, 6000, 16000);

        const original = { show_id : show.Id, season_id : season.Id, parent_id : episode.Id };
        const { uuid } = this.testDb.get('SELECT uuid FROM library_sections WHERE id=1;');
        this.#verifyActionIds(marker.id, uuid, 2, original);

        this.backupDb.run(`
            INSERT INTO actions (
                op, marker_id, parent_id, season_id, show_id, section_id, start, end, created_at, extra_data, section_uuid
            ) VALUES (
                1, ?, ?, ?, ?, 1, 5000, 15000, (strftime('%s','now')), '', ?
            );`, [marker.id, foreign.parent_id, foreign.season_id, foreign.show_id, foreignUuid]);

        this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
        await this.#withReaddedItem(episode.Id, newSectionId, readded, async () => {
            // The actions still belong to the old library, so don't report (and potentially restore) an item in a new one.
            const sameSection = newSectionId === 1;
            this.#verifyActionIds(marker.id, uuid, 2, sameSection ? readded : original);
            this.#verifyActionIds(marker.id, foreignUuid, 1, foreign);

            const purges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
            const reported = !!purges[readded.show_id]?.[readded.season_id]?.[readded.parent_id]?.[marker.id];
            TestHelpers.verify(reported === sameSection,
                `Unexpected purges for an item re-added to section ${newSectionId}: ${JSON.stringify(purges)}`);
        });
    }

    /**
     * Delete and re-add an item that has two markers that were purged and one that still exists. Verify that only the
     * purged markers are reported, and that they can be restored/ignored.
     * @param {number} itemId The metadata id of the original episode/movie.
     * @param {number} sectionId
     * @param {{ show_id: number, season_id: number, parent_id: number }} readded The new metadata ids. */
    async #verifyReaddedPurges(itemId, sectionId, readded) {
        const toRestore = await this.addMarker(itemId, 5000, 15000);
        const toIgnore = await this.addMarker(itemId, 20000, 30000);
        const existing = await this.addMarker(itemId, 40000, 50000);
        this.testDb.run('DELETE FROM taggings WHERE id IN (?, ?);', [toRestore.id, toIgnore.id]);
        this.testDb.run('UPDATE taggings SET metadata_item_id=? WHERE id=?;', [readded.parent_id, existing.id]);

        const isMovie = readded.show_id === -1;
        const hierarchy = isMovie ? [readded.parent_id] : [readded.show_id, readded.season_id, readded.parent_id];
        const verifyPurges = async (...expected) => {
            let purges = await this.send(PostCommands.AllPurges, { sectionId });
            for (const id of expected.length > 0 ? hierarchy : []) {
                TestHelpers.verify(Object.keys(purges).length === 1 && purges[id],
                    `Expected all_purges to only include ${hierarchy.join('/')}, found ${JSON.stringify(purges)}.`);
                purges = purges[id];
            }

            TestHelpers.verify(Object.keys(purges).length === expected.length,
                `Expected all_purges to include ${expected.length} marker(s), found ${JSON.stringify(purges)}.`);

            const purgeCheck = await this.send(PostCommands.PurgeCheck, { id : readded.parent_id });
            TestHelpers.verify(purgeCheck.length === expected.length,
                `Expected purge_check to find ${expected.length} marker(s), found ${purgeCheck.length}.`);

            for (const marker of expected) {
                for (const action of [purges[marker.id], purgeCheck.find(a => a.marker_id === marker.id)]) {
                    this.#verifyPurgedAction(
                        action, marker.id, readded.parent_id, sectionId, 'intro', marker.start, marker.end, false);
                    TestHelpers.verify(action.season_id === readded.season_id && action.show_id === readded.show_id,
                        `Expected season/show ids ${readded.season_id}/${readded.show_id}, found ${action.season_id}/${action.show_id}.`);
                    const itemData = isMovie ? action.movieData : action.episodeData;
                    TestHelpers.verify(itemData?.metadataId === readded.parent_id,
                        `Expected purge to include metadata for ${readded.parent_id}, found ${itemData?.metadataId}.`);
                }
            }
        };

        await this.#withReaddedItem(itemId, sectionId, readded, async () => {
            await verifyPurges(toRestore, toIgnore);

            const response = await this.sendBody(PostCommands.RestorePurges, {
                restoreInfo : JSON.stringify({ restoreIds : [toRestore.id], redeleteIds : [] }),
                sectionId : sectionId,
                resolveType : MarkerConflictResolution.Overwrite,
            });

            TestHelpers.checkError(response);
            const restored = response.newMarkers[readded.parent_id];
            TestHelpers.verify(restored?.length === 1 && Object.keys(response.newMarkers).length === 1,
                `Expected a single restored marker for ${readded.parent_id}, found ${JSON.stringify(response.newMarkers)}.`);
            TestHelpers.validateMarker(restored[0], 'intro', readded.parent_id, readded.season_id, readded.show_id,
                toRestore.start, toRestore.end, 0, false, this.testDb);
            await verifyPurges(toIgnore);

            const result = await this.sendBody(PostCommands.IgnorePurges, {
                purgedIds : [toIgnore.id],
                readdedIds : [],
                sectionId : sectionId,
            });
            TestHelpers.verify(result?.success === true, `Expected ignore_purge to succeed, found ${JSON.stringify(result)}.`);
            await verifyPurges();

            const markers = this.testDb.all('SELECT id FROM taggings WHERE metadata_item_id=?;', [readded.parent_id]);
            TestHelpers.verify(markers.length === 2 && [restored[0].id, existing.id].every(id => markers.some(m => m.id === id)),
                `Expected the re-added item to have the restored and existing markers, found ${JSON.stringify(markers)}.`);

            // The markers should still be handled after rebuilding everything from the backup database.
            await this.send(PostCommands.ServerReload);
            await verifyPurges();
        });
    }

    /**
     * Ensure we find markers that were deleted and re-added by Plex if their episode's show was replaced by a different
     * show in the same library (e.g. after splitting/merging shows), so the original show doesn't have any episodes. */
    async readdedMarkerOfMovedShowTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const newIds = { show_id : 500, season_id : show.Season1.Id };
        await this.#verifyReaddedMarkersOfMovedEpisode(newIds, () => {
            this.#insertShowAndSeason({ show_id : 500, season_id : 501 }, 1);
            this.testDb.run('UPDATE metadata_items SET parent_id=500 WHERE parent_id=?;', [show.Id]);
        }, () => {
            this.testDb.run('UPDATE metadata_items SET parent_id=? WHERE parent_id=500;', [show.Id]);
            this.#deleteItems({ show_id : 500, season_id : 501, parent_id : -1 });
        });
    }

    /**
     * Ensure we find markers that were deleted and re-added by Plex if their episode was moved to a different season of the same show. */
    async readdedMarkerOfMovedEpisodeTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const episodeId = show.Season1.Episode2.Id;
        const moveTo = seasonId => this.testDb.run('UPDATE metadata_items SET parent_id=? WHERE id=?;', [seasonId, episodeId]);
        await this.#verifyReaddedMarkersOfMovedEpisode({ show_id : show.Id, season_id : show.Season2.Id },
            () => moveTo(show.Season2.Id),
            () => moveTo(show.Season1.Id));
    }

    /**
     * Delete Plex-generated markers before and after their episode is moved. Verify that we detect when Plex adds them back,
     * and that they can be re-deleted.
     * @param {{ show_id: number, season_id: number }} newIds The episode's new show/season.
     * @param {() => void} move Moves the episode to its new show/season.
     * @param {() => void} restore Moves the episode back to its original show/season. */
    async #verifyReaddedMarkersOfMovedEpisode(newIds, move, restore) {
        const show = TestBase.DefaultMetadata.Show3;
        const season = show.Season1;
        const episode = season.Episode2;
        const deletedBefore = episode.Marker1;
        const deletedAfter = episode.Marker2;

        const deleteAndReadd = async (markerId) => {
            const original = this.testDb.get('SELECT * FROM taggings WHERE id=?;', [markerId]);
            TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : markerId }));
            this.testDb.run(`
                INSERT INTO taggings
                    (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
            [original.metadata_item_id, original.tag_id, original.index, original.text,
                original.time_offset, original.end_time_offset, original.created_at, original.extra_data]);
            return this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;
        };

        const verifyReadded = (actions, deleted, type, newId) => {
            const action = actions?.[deleted.Id];
            this.#verifyPurgedAction(action, deleted.Id, episode.Id, 1, type, deleted.Start, deleted.End, false);
            TestHelpers.verify(action.readded === true && action.readded_id === newId,
                `Expected ${deleted.Id} to be re-added as ${newId}, found ${action.readded}/${action.readded_id}.`);
        };

        const readdedBefore = await deleteAndReadd(deletedBefore.Id);
        move();
        try {
            await this.send(PostCommands.ServerReload);
            // Disabled if we fail to find purged markers.
            TestHelpers.verify(Config.extendedMarkerStats(), 'Expected extended marker stats to still be available.');

            const readdedAfter = await deleteAndReadd(deletedAfter.Id);
            await this.send(PostCommands.ServerReload);
            TestHelpers.verify(Config.extendedMarkerStats(), 'Expected extended marker stats to still be available.');

            // Re-added markers are grouped by the show/season they belonged to when they were deleted.
            const purges = await this.send(PostCommands.AllPurges, { sectionId : 1 });
            verifyReadded(purges[show.Id]?.[season.Id]?.[episode.Id], deletedBefore, 'intro', readdedBefore);
            verifyReadded(purges[newIds.show_id]?.[newIds.season_id]?.[episode.Id], deletedAfter, 'credits', readdedAfter);

            const redeleteIds = [
                { oldId : deletedBefore.Id, newId : readdedBefore },
                { oldId : deletedAfter.Id, newId : readdedAfter },
            ];
            const response = await this.#restorePurges([], 1, redeleteIds);
            TestHelpers.checkError(response);
            TestHelpers.verify(response.deletedMarkers[episode.Id]?.length === 2,
                `Expected both re-added markers to be deleted, found ${JSON.stringify(response)}.`);
            await this.#verifyNoPurges(1);
        } finally {
            restore();
        }
    }

    /**
     * Temporarily give the given episode/movie new metadata ids, as if it was deleted and re-added, and run the
     * given callback after reloading the server. Metadata isn't reset between tests, so we have to do it ourselves.
     * @param {number} itemId The metadata id of the original episode/movie.
     * @param {number} sectionId The library section to add the item to.
     * @param {{ show_id: number, season_id: number, parent_id: number }} readded The new metadata ids. Show/season are -1 for movies.
     * @param {() => Promise<void>} callback */
    async #withReaddedItem(itemId, sectionId, readded, callback) {
        const original = this.testDb.get('SELECT library_section_id, parent_id FROM metadata_items WHERE id=?;', [itemId]);
        const replaceItem = (oldId, newId, newSectionId, parentId) => {
            this.testDb.run('UPDATE metadata_items SET id=?, library_section_id=?, parent_id=? WHERE id=?;',
                [newId, newSectionId, parentId, oldId]);
            this.testDb.run('UPDATE media_items SET metadata_item_id=? WHERE metadata_item_id=?;', [newId, oldId]);
        };

        const isMovie = readded.show_id === -1;
        if (!isMovie) {
            this.#insertShowAndSeason(readded, sectionId);
        }

        replaceItem(itemId, readded.parent_id, sectionId, isMovie ? null : readded.season_id);
        try {
            await this.send(PostCommands.ServerReload);
            await callback();
        } finally {
            replaceItem(readded.parent_id, itemId, original.library_section_id, original.parent_id);
            this.#deleteItems(readded);
        }
    }

    /**
     * Run the given callback with an additional library available.
     * @param {(sectionId: number) => Promise<void>} callback
     * @param {number} [sectionType] Defaults to a TV library. */
    async #withNewSection(callback, sectionType=2) {
        const sectionId = 4;
        this.testDb.run(`
            INSERT INTO library_sections (id, library_id, name,   section_type, uuid)
            VALUES                       (?,  4,          'New',  ?,            'b9f6cfe5-6a5d-4a5c-8f0c-3d0c6d3f6f4e');`,
        [sectionId, sectionType]);
        try {
            await callback(sectionId);
        } finally {
            this.testDb.run('DELETE FROM library_sections WHERE id=?;', [sectionId]);
        }
    }

    /**
     * Add a show and season for an episode. Use {@linkcode #deleteItems} to remove them.
     * @param {{ show_id: number, season_id: number }} ids
     * @param {number} sectionId */
    #insertShowAndSeason(ids, sectionId) {
        this.#insertItem(ids.show_id, sectionId, 2, null, 'New Show', 1, `show${ids.show_id}`);
        this.#insertItem(ids.season_id, sectionId, 3, ids.show_id, 'New Season', 1, `season${ids.season_id}`);
    }

    /**
     * Add an item to the Plex database. Use {@linkcode #deleteItems} to remove it. */
    #insertItem(id, sectionId, type, parentId, title, index, guid) {
        this.testDb.run(`
            INSERT INTO metadata_items (id, library_section_id, metadata_type, parent_id, title, \`index\`, guid)
            VALUES                     (?,  ?,                  ?,             ?,         ?,     ?,         ?);`,
        [id, sectionId, type, parentId, title, index, guid]);
    }

    /**
     * Remove an episode/movie (and its season/show) from the Plex database.
     * @param {{ show_id: number, season_id: number, parent_id: number }} ids */
    #deleteItems(ids) {
        this.testDb.run('DELETE FROM metadata_items WHERE id IN (?, ?, ?);', [ids.show_id, ids.season_id, ids.parent_id]);
    }

    /**
     * Restore (and/or re-delete) the given purged markers, overwriting any existing markers by default.
     * @param {number[]} restoreIds
     * @param {number} sectionId
     * @param {{ oldId: number, newId: number }[]} [redeleteIds]
     * @param {boolean} [raw] Whether to return the raw response.
     * @param {number} [resolveType] How to resolve conflicts with existing markers. */
    #restorePurges(restoreIds, sectionId, redeleteIds=[], raw=false, resolveType=MarkerConflictResolution.Overwrite) {
        return this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds, redeleteIds }),
            sectionId : sectionId,
            resolveType : resolveType,
        }, raw);
    }

    /**
     * Verify that the given purged markers can't be restored (and/or re-deleted).
     * @param {number[]} restoreIds
     * @param {number} sectionId
     * @param {{ oldId: number, newId: number }[]} [redeleteIds] */
    async #verifyRestoreRejected(restoreIds, sectionId, redeleteIds=[]) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#restorePurges(restoreIds, sectionId, redeleteIds, true /*raw*/);
        await TestHelpers.verifyBadRequest(response, 'restore of an item outside of the library');
    }

    /**
     * Verify that there aren't any purged markers in the given section.
     * @param {number} sectionId
     * @param {number} [metadataId] If set, also check for purges for this specific item. */
    async #verifyNoPurges(sectionId, metadataId=null) {
        const purges = await this.send(PostCommands.AllPurges, { sectionId });
        TestHelpers.verify(Object.keys(purges).length === 0,
            `Expected no purges in section ${sectionId}, found ${JSON.stringify(purges)}.`);

        if (metadataId !== null) {
            const purgeCheck = await this.send(PostCommands.PurgeCheck, { id : metadataId });
            TestHelpers.verify(purgeCheck.length === 0,
                `Expected no purges for ${metadataId}, found ${JSON.stringify(purgeCheck)}.`);
        }
    }

    /**
     * Verify that all actions for the given marker have the expected metadata ids.
     * @param {number} markerId
     * @param {string} sectionUuid
     * @param {number} expectedCount The number of actions we expect to find.
     * @param {{ show_id: number, season_id: number, parent_id: number }} expectedIds */
    #verifyActionIds(markerId, sectionUuid, expectedCount, expectedIds) {
        const actions = this.backupDb.all(
            'SELECT show_id, season_id, parent_id FROM actions WHERE marker_id=? AND section_uuid=?;', [markerId, sectionUuid]);
        TestHelpers.verify(actions.length === expectedCount,
            `Expected ${expectedCount} action(s) for marker ${markerId} in section ${sectionUuid}, found ${actions.length}.`);
        for (const action of actions) {
            for (const [column, expected] of Object.entries(expectedIds)) {
                TestHelpers.verify(action[column] === expected,
                    `Expected ${column} in section ${sectionUuid} to be ${expected}, found ${action[column]}.`);
            }
        }
    }

    /**
     * Simulate Plex adding back a Plex-generated marker after the user deleted it.
     * @param {number} metadataId The episode/movie to add the marker to.
     * @returns {Promise<{ oldId: number, newId: number }>} The deleted marker, and the marker Plex added in its place. */
    async #createReaddedMarker(metadataId) {
        const addPlexMarker = () => {
            this.testDb.run(`
                INSERT INTO taggings
                    (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
                SELECT ?, tag_id, 0, text, 8000, 24000, created_at, extra_data FROM taggings WHERE id=?;`,
            [metadataId, TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1.Id]);
            return this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;
        };

        const oldId = addPlexMarker();
        await this.send(PostCommands.ServerReload);
        TestHelpers.checkError(await this.send(PostCommands.DeleteMarker, { id : oldId }));
        const newId = addPlexMarker();
        await this.send(PostCommands.ServerReload);
        return { oldId, newId };
    }

    /**
     * Add a tracked marker, remove it directly from the Plex database, then reload server state. */
    async #createPurgedMarker(metadataId, startMs, endMs, markerType='intro', final=false) {
        const marker = await this.addMarker(metadataId, startMs, endMs, markerType, final);
        this.testDb.run(`DELETE FROM taggings WHERE id=${marker.id};`);
        await this.send(PostCommands.ServerReload);
        return marker;
    }

    /**
     * Verify the basic fields returned for a purged marker action.
     * @param {MarkerAction} action
     * @param {number} markerId
     * @param {number} parentId
     * @param {number} sectionId
     * @param {string} markerType
     * @param {number} start
     * @param {number} end
     * @param {boolean} final */
    #verifyPurgedAction(action, markerId, parentId, sectionId, markerType, start, end, final) {
        TestHelpers.verify(action, `Expected purge data for marker ${markerId}.`);
        TestHelpers.verify(action.marker_id === markerId,
            `Expected purged marker id to be ${markerId}, found ${action.marker_id}.`);
        TestHelpers.verify(action.parent_id === parentId,
            `Expected purged parent id to be ${parentId}, found ${action.parent_id}.`);
        TestHelpers.verify(action.section_id === sectionId,
            `Expected purged section id to be ${sectionId}, found ${action.section_id}.`);
        TestHelpers.verify(action.marker_type === markerType,
            `Expected purged marker type to be ${markerType}, found ${action.marker_type}.`);
        TestHelpers.verify(action.start === start,
            `Expected purged marker start to be ${start}, found ${action.start}.`);
        TestHelpers.verify(action.end === end,
            `Expected purged marker end to be ${end}, found ${action.end}.`);
        TestHelpers.verify(Boolean(action.final) === final,
            `Expected purged marker final to be ${final}, found ${action.final}.`);
    }
}

export default PurgeTest;
