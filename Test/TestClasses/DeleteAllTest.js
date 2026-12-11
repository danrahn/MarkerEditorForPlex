import { BackupManager, MarkerBackupManager } from '../../Server/MarkerBackupManager.js';
import { MarkerEnum, MarkerType } from '../../Shared/MarkerType.js';
import { MarkerCache } from '../../Server/MarkerCacheManager.js';
import MarkerEditCache from '../../Server/MarkerEditCache.js';
import { PlexQueries } from '../../Server/PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

class DeleteAllTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.deleteAllMarkersTVTest,
            this.deleteAllMarkersMovieTest,
            this.deleteIntroMarkersTVTest,
            this.deleteIntroMarkersMovieTest,
            this.deleteCreditsMarkersTVTest,
            this.deleteCreditsMarkersMovieTest,
            this.deleteAdMarkersTest,
            this.deleteBadSectionNoOpTest,
            this.deleteAllInvalidDeleteTypeIsClean,
            this.deleteAllPreservesUnseededSectionTest,
            this.deleteAllUpdatesEditCacheTest,
            this.deleteAllPreservesUnrelatedPurgesTest,
            this.deleteAllWithoutPurgeCacheTest,
            this.deleteAllWithBackupFailureTest,
            this.deleteAllWithoutExtendedStatsTest,
        ];
    }

    className() { return 'DeleteAllTest'; }

    /** Reset the config file, as some tests modify it. The server rereads it when resuming for the next test. */
    testMethodTeardown() {
        this.setupConfig();
    }

    /**
     * Delete all markers from library section 1 (TV shows) */
    async deleteAllMarkersTVTest() {
        this.#verifyShowMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.All });

        // TODO: Better tracking of '6' if/when it changes. It'd be much easier to have a single source of truth.
        TestHelpers.verify(data.deleted === 6, `Expected 6 markers to be deleted from section 1, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 6, `Expected 6 markers to be deleted from section 1 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Show1.Id, dm.Show2.Id, dm.Show3.Id);

        // Ensure the movie library was not affected
        this.#verifyMovieMarkerCountPrecondition();
    }

    /**
     * Delete all markers from library section 2 (Movies) */
    async deleteAllMarkersMovieTest() {
        this.#verifyMovieMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.All });

        TestHelpers.verify(data.deleted === 5, `Expected 5 markers to be deleted from section 2, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 5, `Expected 5 markers to be deleted from section 2 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Movie1.Id, dm.Movie2.Id, dm.Movie3.Id);

        // Ensure the TV library was not affected
        this.#verifyShowMarkerCountPrecondition();
    }

    /**
     * Delete intro markers from library section 1 (TV shows) */
    async deleteIntroMarkersTVTest() {
        this.#verifyShowMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.Intro });

        // TODO: Better tracking of '6' if/when it changes. It'd be much easier to have a single source of truth.
        TestHelpers.verify(data.deleted === 4, `Expected 4 markers to be deleted from section 1, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 4, `Expected 4 markers to be deleted from section 1 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Show1.Id, dm.Show2.Id);
        this.#verifyMarkerCount(dm.Show3.Id, 2, MarkerType.Credits);
        this.#verifyMovieMarkerCountPrecondition();
    }

    /**
     * Delete intro markers from library section 2 (Movies) */
    async deleteIntroMarkersMovieTest() {
        this.#verifyMovieMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.Intro });

        TestHelpers.verify(data.deleted === 2, `Expected 2 markers to be deleted from section 2, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 2, `Expected 2 markers to be deleted from section 2 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Movie1.Id, dm.Movie3.Id);
        this.#verifyMarkerCount(dm.Movie2.Id, 3);
        this.#verifyShowMarkerCountPrecondition();
    }

    /**
     * Delete credits markers from library section 1 (TV shows) */
    async deleteCreditsMarkersTVTest() {
        this.#verifyShowMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.Credits });

        // TODO: Better tracking of '6' if/when it changes. It'd be much easier to have a single source of truth.
        TestHelpers.verify(data.deleted === 2, `Expected 2 markers to be deleted from section 1, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 2, `Expected 2 markers to be deleted from section 1 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Show2.Id);
        this.#verifyMarkerCount(dm.Show1.Id, 1, MarkerType.Intro);
        this.#verifyMarkerCount(dm.Show3.Id, 3, MarkerType.Intro);
        this.#verifyMovieMarkerCountPrecondition();
    }

    /**
     * Delete credits markers from library section 2 (Movies) */
    async deleteCreditsMarkersMovieTest() {
        this.#verifyMovieMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.Credits });

        TestHelpers.verify(data.deleted === 2, `Expected 2 markers to be deleted from section 2, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 2, `Expected 2 markers to be deleted from section 2 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Movie1.Id);
        this.#verifyMarkerCount(dm.Movie2.Id, 2);
        this.#verifyMarkerCount(dm.Movie3.Id, 1, MarkerType.Intro);
        this.#verifyShowMarkerCountPrecondition();
    }

    /**
     * Delete ad markers from library section 2 (Movies) */
    async deleteAdMarkersTest() {
        this.#verifyMovieMarkerCountPrecondition();

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.Ad });

        TestHelpers.verify(data.deleted === 1, `Expected 1 marker to be deleted from section 2, got ${data.deleted}`);
        TestHelpers.verify(data.cacheDeleted === 1, `Expected 1 marker to be deleted from section 2 cache, got ${data.cacheDeleted}`);

        // Nothing in our backup database
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);

        const dm = TestBase.DefaultMetadata;
        this.#verifyNoMarkers(dm.Movie1.Id);
        this.#verifyMarkerCount(dm.Movie2.Id, 3);
        this.#verifyMarkerCount(dm.Movie3.Id, 1, MarkerType.Intro);
        this.#verifyShowMarkerCountPrecondition();
    }

    /**
     * Don't do anything if a bad section is provided. */
    async deleteBadSectionNoOpTest() {
        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 3, deleteType : MarkerEnum.Intro | MarkerEnum.Credits });
        TestHelpers.verify(data.deleted === 0, `Expected no deleted markers when nuking invalid section, got ${data.deleted}`);
        TestHelpers.verify(data.deleted === 0, `Expected no deleted cached markers when nuking invalid section, got ${data.cacheDeleted}`);
        TestHelpers.verify(data.backupDeleted === 0, `Didn't expect any backup markers to be deleted, got ${data.backupDeleted}`);
    }

    /**
     * Calling nuke_section with an invalid deleteType (0 = no marker types) should reject cleanly,
     * not delete random markers. */
    async deleteAllInvalidDeleteTypeIsClean() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : 0 }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'nuke_section with deleteType=0');

        // All TV markers should remain intact.
        this.#verifyShowMarkerCountPrecondition();
    }

    /**
     * Calling nuke_section on one section must not affect the other library section. */
    async deleteAllPreservesUnseededSectionTest() {
        // Nuke section 2 (Movies) and verify section 1 (TV) is untouched.
        await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.All });
        this.#verifyShowMarkerCountPrecondition();
    }

    /**
     * The created/modified data of deleted markers should be cleared out, even if there are no purged markers. */
    async deleteAllUpdatesEditCacheTest() {
        const dm = TestBase.DefaultMetadata;
        const intro = await this.addMarker(dm.Show1.Season1.Episode1.Id, 10000, 20000, MarkerType.Intro);
        const credits = await this.addMarker(dm.Show1.Season1.Episode1.Id, 30000, 40000, MarkerType.Credits);
        const movieIntro = await this.addMarker(dm.Movie1.Id, 10000, 20000, MarkerType.Intro);
        const edited = dm.Show1.Season1.Episode2.Marker1.Id;
        await this.editMarker(edited, 15000, 46000, MarkerType.Intro);
        for (const id of [intro.id, credits.id, movieIntro.id]) {
            TestHelpers.verify(MarkerEditCache.getUserCreated(id), `Expected marker ${id} to be user created.`);
        }

        TestHelpers.verify(MarkerEditCache.getModifiedAt(edited) !== null, `Expected marker ${edited} to have a modified date.`);

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        let data = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.Intro });
        TestHelpers.verify(data.backupDeleted === 2, `Expected 2 backup entries to be deleted, got ${data.backupDeleted}`);
        this.#verifyNoEditData(intro.id);
        this.#verifyNoEditData(edited);

        TestHelpers.verify(MarkerEditCache.getUserCreated(credits.id), `Expected credits marker to still be user created.`);
        TestHelpers.verify(MarkerEditCache.getUserCreated(movieIntro.id), `Expected movie marker to still be user created.`);

        data = await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.All });
        TestHelpers.verify(data.backupDeleted === 1, `Expected 1 backup entry to be deleted, got ${data.backupDeleted}`);
        this.#verifyNoEditData(movieIntro.id);
        TestHelpers.verify(MarkerEditCache.getUserCreated(credits.id), `Expected credits marker to still be user created.`);
    }

    /**
     * Only purged markers of the given type in the given section should be removed. */
    async deleteAllPreservesUnrelatedPurgesTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        const movieId = TestBase.DefaultMetadata.Movie1.Id;
        const intro = await this.addMarker(episodeId, 10000, 20000, MarkerType.Intro);
        const credits = await this.addMarker(episodeId, 30000, 40000, MarkerType.Credits);
        const movieIntro = await this.addMarker(movieId, 10000, 20000, MarkerType.Intro);
        this.testDb.run('DELETE FROM taggings WHERE id IN (?, ?, ?);', [intro.id, credits.id, movieIntro.id]);
        await this.send(PostCommands.ServerReload);
        TestHelpers.verify(BackupManager.purgeCount() === 3, `Expected 3 purged markers, found ${BackupManager.purgeCount()}`);

        const verifyPurges = async (tvIds, movieIds) => {
            const tv = await this.send(PostCommands.AllPurges, { sectionId : 1 });
            const movies = await this.send(PostCommands.AllPurges, { sectionId : 2 });
            TestHelpers.verify(Object.keys(tv[show.Id]?.[show.Season1.Id]?.[episodeId] ?? {}).join() === tvIds.join(),
                `Expected TV purges to be [${tvIds}], found ${JSON.stringify(tv)}`);
            TestHelpers.verify(Object.keys(movies[movieId] ?? {}).join() === movieIds.join(),
                `Expected movie purges to be [${movieIds}], found ${JSON.stringify(movies)}`);
        };

        await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.Intro });
        await verifyPurges([credits.id], [movieIntro.id]);

        await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.All });
        await verifyPurges([credits.id], []);

        // Nothing should come back after rebuilding everything from scratch.
        await this.send(PostCommands.ServerReload);
        await verifyPurges([credits.id], []);
    }

    /**
     * The purge cache might not exist if we previously failed to rebuild it. Markers should still be deleted
     * successfully, without making it look like the purge cache was properly initialized. */
    async deleteAllWithoutPurgeCacheTest() {
        const marker = await this.addMarker(TestBase.DefaultMetadata.Show1.Season1.Episode1.Id, 10000, 20000);
        const movieMarker = await this.addMarker(TestBase.DefaultMetadata.Movie1.Id, 10000, 20000);

        const buildAllPurges = MarkerBackupManager.prototype.buildAllPurges;
        MarkerBackupManager.prototype.buildAllPurges = () => { throw new Error('Test failure in buildAllPurges'); };

        let failed = false;
        try {
            BackupManager.rebuildPurges();
        } catch {
            failed = true;
        } finally {
            MarkerBackupManager.prototype.buildAllPurges = buildAllPurges;
        }

        TestHelpers.verify(failed && MarkerCache, 'Expected to fail to rebuild purges, but still have a marker cache.');

        for (const [sectionId, id, count] of [[1, marker.id, 7], [2, movieMarker.id, 6]]) {
            /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
            const data = await this.send(PostCommands.Nuke, { sectionId : sectionId, deleteType : MarkerEnum.All });
            TestHelpers.verify(data.deleted === count && data.cacheDeleted === count && data.backupDeleted === 1,
                `Expected ${count} deleted markers and one deleted backup entry, found ${JSON.stringify(data)}`);
            TestHelpers.verify(this.#backupCount(id) === 0, `Expected no backup entries for marker ${id}`);
            TestHelpers.verify(!MarkerCache.markerExists(id), `Expected marker ${id} to be removed from the marker cache.`);
            this.#verifyNoEditData(id);

            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const purges = await this.send(PostCommands.AllPurges, { sectionId }, true /*raw*/);
            await TestHelpers.verifyError(purges, 500, 'all_purges without a purge cache');
        }
    }

    /**
     * If we can't delete from the backup database, the marker cache should still match the Plex database,
     * and trying again should remove everything else. */
    async deleteAllWithBackupFailureTest() {
        const marker = await this.addMarker(TestBase.DefaultMetadata.Show1.Season1.Episode1.Id, 10000, 20000);

        const nukeSection = MarkerBackupManager.prototype.nukeSection;
        MarkerBackupManager.prototype.nukeSection = () => { throw new Error('Test failure in nukeSection'); };

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.All }, true /*raw*/);
            await TestHelpers.verifyError(response, 500, 'nuke_section with a backup database failure');
        } finally {
            MarkerBackupManager.prototype.nukeSection = nukeSection; // eslint-disable-line require-atomic-updates
        }

        TestHelpers.verify(PlexQueries.getMarkersAuto(TestBase.DefaultMetadata.Show1.Id).markers.length === 0,
            `Expected Show1's markers to be deleted.`);
        TestHelpers.verify(!MarkerCache.markerExists(marker.id), `Expected marker ${marker.id} to be removed from the marker cache.`);
        TestHelpers.verify(this.#backupCount(marker.id) === 1, `Expected marker ${marker.id} to still be in the backup database.`);

        /** @type {{ deleted : number, backupDeleted : number, cacheDeleted : number }} */
        const data = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.All });
        TestHelpers.verify(data.deleted === 0 && data.cacheDeleted === 0 && data.backupDeleted === 1,
            `Expected only a backup entry to be deleted, found ${JSON.stringify(data)}`);
        this.#verifyNoEditData(marker.id);
    }

    /**
     * Deleting all markers isn't available when extended stats are disabled. Make sure that nothing is deleted. */
    async deleteAllWithoutExtendedStatsTest() {
        this.createConfig({ features : { extendedMarkerStats : false } });
        await this.suspend();
        await this.resume();
        TestHelpers.verify(!MarkerCache, 'Expected no marker cache with extended stats disabled.');

        const marker = await this.addMarker(TestBase.DefaultMetadata.Show2.Season1.Episode1.Id, 10000, 20000);

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : MarkerEnum.All }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'nuke_section without extended stats');

        this.#verifyMarkerCount(TestBase.DefaultMetadata.Show1.Id, 1);
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Show2.Id, 1);
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Show3.Id, 5);
        TestHelpers.verify(this.#backupCount(marker.id) === 1, `Expected marker ${marker.id} to still be in the backup database.`);
        TestHelpers.verify(MarkerEditCache.getUserCreated(marker.id), `Expected marker ${marker.id} to still be user created.`);
    }

    /**
     * Verify that we don't have any created/modified data for the given marker.
     * @param {number} markerId */
    #verifyNoEditData(markerId) {
        TestHelpers.verify(!MarkerEditCache.getUserCreated(markerId), `Expected deleted marker ${markerId} to not be user created.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(markerId) === null, `Expected no modified date for marker ${markerId}.`);
    }

    /**
     * Return the number of backup entries for the given marker.
     * @param {number} markerId */
    #backupCount(markerId) {
        return this.backupDb.get('SELECT COUNT(*) AS count FROM actions WHERE marker_id=?;', [markerId]).count;
    }

    /**
     * Quick check to ensure our TV library has the expected number of markers. */
    #verifyShowMarkerCountPrecondition() {
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Show1.Id, 1);
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Show2.Id, 0);
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Show3.Id, 5);
    }

    /**
     * Quick check to ensure our TV library has the expected number of markers. */
    #verifyMovieMarkerCountPrecondition() {
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Movie1.Id, 0);
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Movie2.Id, 4);
        this.#verifyMarkerCount(TestBase.DefaultMetadata.Movie3.Id, 1);
    }

    /**
     * Verify that all the given metadata ids have no markers associated with them.
     * @param  {...number} metadataIds */
    #verifyNoMarkers(...metadataIds) {
        for (const metadataId of metadataIds) {
            this.#verifyMarkerCount(metadataId, 0);
        }
    }

    /**
     * Ensure the media item with the given metadata id has the given number of markers.
     * @param {number} metadataId
     * @param {number} expected
     * @param {string?} markerType Marker type. If not provided, marker type won't be checked */
    #verifyMarkerCount(metadataId, expected, markerType) {
        // TODO: Are we okay reaching into the service, or should this be a generic request for all markers for a given id?
        // That endpoint doesn't exist yet, so broadly it might be worth adding an endpoint (or adjusting the query endpoint)
        // to accept an arbitrary metadata id, not locked to a leaf type.
        const markers = PlexQueries.getMarkersAuto(metadataId);
        TestHelpers.verify(
            markers.markers.length === expected,
            `Expected metadataId ${metadataId} to have ${expected} markers, found ${markers.markers.length}`);

        if (!markerType) {
            return;
        }

        for (const marker of markers.markers) {
            TestHelpers.verify(marker.marker_type === markerType, `Expected marker type ${markerType}, found ${marker.marker_type}`);
        }
    }
}


export default DeleteAllTest;
