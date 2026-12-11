import { MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

/** @typedef {!import('../../Server/MarkerBackupManager').MarkerAction} MarkerAction */

class PurgeTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.purgeCheckEpisodeTest,
            this.allPurgesTvTest,
            this.restorePurgedEpisodeMarkerTest,
            this.ignorePurgedEpisodeMarkerTest,
            this.allPurgesMovieTest,
            this.restorePurgesWithMergeConflictTest,
            this.restorePurgesWithIgnoreConflictTest,
            this.restorePurgesWithRedeleteTest,
            this.purgeOfEditedMarkerTest,
            this.purgeOfFinalCreditsMarkerPreservesFlagsTest,
            this.allPurgesEmptySectionReturnsEmptyTest,
            this.ignorePurgesOfNonexistentMarkerNoOpTest,
            this.restorePurgeMovieMarkerTest,
            this.concurrentPurgesFromTwoSectionsTest,
            this.readdedEpisodeSkipsOtherServerActionsTest,
            this.readdedEpisodeInNewSectionTest,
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

        const result = await this.send(PostCommands.IgnorePurges, {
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
     * the existing marker should be replaced by a merged marker spanning both ranges. */
    async restorePurgesWithMergeConflictTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;
        const purgedMarker = await this.#createPurgedMarker(episode.Id, 10000, 30000);

        // Add a conflicting marker to the live DB that overlaps the purged range.
        const existing = await this.addMarker(episode.Id, 25000, 50000, 'intro');

        const response = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarker.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Merge,
        });

        // Merge replaces both markers with a single span from min(start) to max(end).
        const newMarkers = response.newMarkers[episode.Id] || [];
        const deletedMarkers = response.deletedMarkers[episode.Id] || [];
        const modifiedMarkers = response.modifiedMarkers[episode.Id] || [];

        const mergedFromNew = newMarkers.find(m => m.start === 10000 && m.end === 50000);
        const mergedFromMod = modifiedMarkers.find(m => m.start === 10000 && m.end === 50000);
        TestHelpers.verify(mergedFromNew || mergedFromMod,
            `Expected a merged marker spanning [10000, 50000], found newMarkers=${JSON.stringify(newMarkers)}, ` +
            `modifiedMarkers=${JSON.stringify(modifiedMarkers)}.`);

        // The conflicting marker should either be in deletedMarkers (replaced) or modifiedMarkers (expanded).
        const replacedExisting = deletedMarkers.some(m => m.id === existing.id)
            || modifiedMarkers.some(m => m.id === existing.id);
        TestHelpers.verify(replacedExisting,
            `Expected existing marker ${existing.id} to be deleted or modified after merge, ` +
            `deleted=${JSON.stringify(deletedMarkers)}, modified=${JSON.stringify(modifiedMarkers)}.`);

        // Subsequent purge_check should be empty.
        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges.length === 0,
            `Expected merged marker to clear purge_check, found ${purges.length} entries.`);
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
     * Restore purges with `redeleteIds`: used when Plex regenerated a marker that the user had deleted.
     * The new (regenerated) marker should be deleted before the purge is processed. */
    async restorePurgesWithRedeleteTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;

        // Simulate the lifecycle: Plex creates a marker, user deletes it, Plex regenerates it with a new id.
        const original = await this.addMarker(episode.Id, 8000, 24000, 'intro');
        const originalDelete = await this.send(PostCommands.DeleteMarker, { id : original.id });
        TestHelpers.verify(originalDelete?.id === original.id,
            `Expected delete of marker ${original.id} to succeed.`);

        // Plex re-generates the marker - simulated by adding it back manually via the API at the same offsets.
        // It gets a new id.
        const regenerated = await this.addMarker(episode.Id, 8000, 24000, 'intro');
        TestHelpers.verify(regenerated.id !== original.id,
            'Expected regenerated marker to have a different id.');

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
        const result = await this.send(PostCommands.IgnorePurges, {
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
     * actions are still associated with the old library's section_uuid, but should be updated. */
    async readdedEpisodeInNewSectionTest() {
        const newSectionId = 4;
        this.testDb.run(`
            INSERT INTO library_sections (id, library_id, name, section_type, uuid)
            VALUES                       (?,  4,          'TV2', 2,           'b9f6cfe5-6a5d-4a5c-8f0c-3d0c6d3f6f4e');`,
        [newSectionId]);
        try {
            await this.#verifyReaddedEpisode(newSectionId);
        } finally {
            this.testDb.run('DELETE FROM library_sections WHERE id=?;', [newSectionId]);
        }
    }

    /**
     * Add and edit a marker, then delete its episode and re-add it (i.e. the same guid, but a new metadata id), making
     * sure that only this server's actions are updated to point to the new episode.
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

        const { guid } = this.testDb.get('SELECT guid FROM metadata_items WHERE id=?;', [episode.Id]);
        const insertItem = (id, sectionId, type, parentId, title, index, itemGuid) => this.testDb.run(`
            INSERT INTO metadata_items (id, library_section_id, metadata_type, parent_id, title, \`index\`, guid)
            VALUES                     (?,  ?,                  ?,             ?,         ?,     ?,         ?);`,
        [id, sectionId, type, parentId, title, index, itemGuid]);

        this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
        this.testDb.run('DELETE FROM metadata_items WHERE id=?;', [episode.Id]);
        try {
            insertItem(readded.show_id, newSectionId, 2, null, 'Readded Show', 1, 'readdedShow');
            insertItem(readded.season_id, newSectionId, 3, readded.show_id, 'Readded Season', 1, 'readdedSeason');
            insertItem(readded.parent_id, newSectionId, 4, readded.season_id, 'Episode3', 3, guid);

            await this.send(PostCommands.ServerReload);

            this.#verifyActionIds(marker.id, uuid, 2, readded);
            this.#verifyActionIds(marker.id, foreignUuid, 1, foreign);
        } finally {
            // Metadata items aren't reset between tests.
            this.testDb.run('DELETE FROM metadata_items WHERE id IN (?, ?, ?);', Object.values(readded));
            insertItem(episode.Id, 1, 4, season.Id, 'Episode3', 3, guid);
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
