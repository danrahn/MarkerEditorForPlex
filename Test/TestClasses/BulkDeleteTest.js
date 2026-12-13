/* eslint-disable max-len */
import { MarkerEnum, MarkerType } from '../../Shared/MarkerType.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { BaseLog, ConsoleLog } from '../../Shared/ConsoleLog.js';

/** @typedef {!import('../../Shared/PlexTypes').SerializedEpisodeData} SerializedEpisodeData */
/** @typedef {!import('../../Shared/PlexTypes').SerializedMarkerData} SerializedMarkerData */

/**
 * Tests functionality of the bulk_delete endpoint.
 */
class BulkDeleteTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.dryRunEpisodeTest,
            this.dryRunSeasonTest,
            this.dryRunShowTest,
            this.dryRunMovieTest,
            this.bulkDeleteEpisodeTest,
            this.bulkDeleteSeasonTest,
            this.bulkDeleteShowTest,
            this.bulkDeleteEpisodeWithIgnoreTest,
            this.bulkDeleteSeasonWithIgnoreTest,
            this.bulkDeleteShowWithIgnoreTest,
            this.bulkDeleteIntroTest,
            this.bulkDeleteCreditsTest,
            this.bulkDeleteOnMovieRejectedTest,
            this.bulkDeleteWithEmptyIgnoreNoOpTest,
            this.bulkDeleteAdMarkersDoesNotTouchIntroOrCreditsTest,
            this.bulkDeleteDryRunDoesNotModifyDbTest,
            this.bulkDeleteEpisodeWithNoMarkersIsNoOpTest,
            this.dryRunEpisodeDataForNonMatchingMarkersTest,
            this.dryRunNothingToDeleteSkipsEpisodeQueryTest,
        ];
    }

    className() { return 'BulkDeleteTest'; }

    async dryRunEpisodeTest() {
        // Single marker
        let episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        let response = await this.#bulkDelete(episode.Id, true);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 1, `Expected 1 marker in dry run, found ${length}`);
        TestHelpers.validateMarker(response.markers[0], 'intro', episode.Id, null, null, episode.Marker1.Start, episode.Marker1.End, episode.Marker1.Index, episode.Marker1.Final, this.testDb);
        TestHelpers.verify(response.episodeData && response.episodeData[episode.Id], `Expected dry run to have episode data for ${episode.Id}, didn't find any.`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 0, `Dry run should never have deleted markers, found ${length}`);

        // Multiple markers
        episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;
        response = await this.#bulkDelete(episode.Id, true);
        length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 3, `Expected 3 markers in dry run, found ${length}`);
        TestHelpers.validateMarker(response.markers[0], episode.Marker1.Type, episode.Id, null, null, episode.Marker1.Start, episode.Marker1.End, episode.Marker1.Index, episode.Marker1.Final, this.testDb);
        // TODO: Credits
        TestHelpers.validateMarker(response.markers[1], null, episode.Id, null, null, episode.Marker2.Start, episode.Marker2.End, episode.Marker2.Index, null, this.testDb);
        // TODO: Credits
        TestHelpers.validateMarker(response.markers[2], null, episode.Id, null, null, episode.Marker3.Start, episode.Marker3.End, episode.Marker3.Index, null, this.testDb);
        TestHelpers.verify(response.episodeData && response.episodeData[episode.Id], `Expected dry run to have episode data for ${episode.Id}, didn't find any.`);
        TestHelpers.verify(Object.keys(response.episodeData).length === 1, `Expected data for a single episode, found ${Object.keys(response.episodeData).length}.`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 0, `Dry run should never have deleted markers, found ${length}`);
    }

    async dryRunSeasonTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const response = await this.#bulkDelete(season.Id, true);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 4, `Expected 3 markers in dry run, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 0, `Dry run should never have deleted markers, found ${length}`);
        const sorted = response.markers.sort((a, b) => a.id - b.id);
        let i = 0;
        for (const testMarker of [season.Episode1.Marker1, season.Episode2.Marker1, season.Episode2.Marker2, season.Episode2.Marker3]) {
            // TODO: Credits
            TestHelpers.validateMarker(sorted[i++], null, null, season.Id, null, testMarker.Start, testMarker.End, testMarker.Index, null, this.testDb);
        }


        TestHelpers.verify(response.episodeData && response.episodeData[season.Episode1.Id], `Expected dry run to have episode data for ${season.Episode1.Id}, didn't find any.`);
        TestHelpers.verify(response.episodeData[season.Episode2.Id], `Expected dry run to have episode data for ${season.Episode2.Id}, didn't find any.`);
        TestHelpers.verify(Object.keys(response.episodeData).length === 2, `Expected data for two episodes, found ${Object.keys(response.episodeData).length}.`);
    }

    async dryRunShowTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const response = await this.#bulkDelete(show.Id, true);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 5, `Expected 5 markers in dry run, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 0, `Dry run should never have deleted markers, found ${length}`);
        const sorted = response.markers.sort((a, b) => a.id - b.id);
        let i = 0;
        for (const testMarker of [show.Season1.Episode1.Marker1, show.Season1.Episode2.Marker1, show.Season1.Episode2.Marker2, show.Season1.Episode2.Marker3, show.Season2.Episode1.Marker1]) {
            // TODO: Credits
            TestHelpers.validateMarker(sorted[i++], null, null, null, show.Id, testMarker.Start, testMarker.End, testMarker.Index, null, this.testDb);
        }

        for (const id of [show.Season1.Episode1.Id, show.Season1.Episode2.Id, show.Season2.Episode1.Id]) {
            TestHelpers.verify(response.episodeData && response.episodeData[id], `Expected dry run to have episode data for ${id}, didn't find any.`);
        }
    }

    async dryRunMovieTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#bulkDelete(100, true, MarkerEnum.All, [], true /*raw*/);
        TestHelpers.verifyBadRequest(response);
    }

    async bulkDeleteEpisodeTest() {
        // Single marker
        let episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        let response = await this.#bulkDelete(episode.Id, false /*dryRun*/);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 0, `Expected bulk delete without ignore list to return empty marker array, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 1, `Expected 1 deleted marker, found ${length}`);

        const fakeMarker = { id : episode.Marker1.Id };
        TestHelpers.validateMarker(fakeMarker, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);

        // Multiple markers
        episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;
        response = await this.#bulkDelete(episode.Id, false /*dryRun*/);
        length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 0, `Expected bulk delete without ignore list to return empty marker array, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 3, `Expected 3 deleted markers, found ${length}`);

        const fakeMarker1 = { id : episode.Marker1.Id };
        TestHelpers.validateMarker(fakeMarker1, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        const fakeMarker2 = { id : episode.Marker2.Id };
        TestHelpers.validateMarker(fakeMarker2, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
    }

    async bulkDeleteSeasonTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const response = await this.#bulkDelete(season.Id, false);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 0, `Expected bulk delete without ignore list to return empty marker array, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 4, `Expected 4 deleted markers, found ${length}`);

        for (const testMarker of [season.Episode1.Marker1, season.Episode2.Marker1, season.Episode2.Marker2]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        }
    }

    async bulkDeleteShowTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const response = await this.#bulkDelete(show.Id, false);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 0, `Expected bulk delete without ignore list to return empty marker array, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 5, `Expected 5 deleted markers, found ${length}`);

        for (const testMarker of [show.Season1.Episode1.Marker1, show.Season1.Episode2.Marker1, show.Season1.Episode2.Marker2, show.Season2.Episode1.Marker1]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        }
    }

    async bulkDeleteEpisodeWithIgnoreTest() {
        // Single marker, make sure we're okay with an empty delete
        let episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        let response = await this.#bulkDelete(episode.Id, false /*dryRun*/, MarkerEnum.All, [episode.Marker1.Id]);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 1, `Expected bulk delete ignore list to return marker array of size 1, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 0, `Expected 0 deleted markers, found ${length}`);

        // Make sure it's not deleted
        const fakeMarker = { id : episode.Marker1.Id };
        TestHelpers.validateMarker(fakeMarker, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);

        // Multiple markers
        episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;
        response = await this.#bulkDelete(episode.Id, false /*dryRun*/, MarkerEnum.All, [episode.Marker2.Id]);
        length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 1, `Expected bulk delete ignore list to return marker array of size 1, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 2, `Expected 2 deleted markers, found ${length}`);

        const fakeMarker1 = { id : episode.Marker1.Id };
        TestHelpers.validateMarker(fakeMarker1, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        const fakeMarker2 = { id : episode.Marker2.Id, index : 0 };
        TestHelpers.validateMarker(fakeMarker2, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
        const fakeMarker3 = { id : episode.Marker3.Id, index : 0 };
        TestHelpers.validateMarker(fakeMarker3, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
    }

    async bulkDeleteSeasonWithIgnoreTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const response = await this.#bulkDelete(season.Id, false, MarkerEnum.All, [season.Episode2.Marker2.Id]);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 1, `Expected bulk delete ignore list of 1 to return marker array of length 1, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 3, `Expected 3 deleted markers, found ${length}`);

        for (const testMarker of [season.Episode1.Marker1, season.Episode2.Marker1, season.Episode2.Marker3]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        }

        TestHelpers.validateMarker({ id : season.Episode2.Marker2.Id }, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
    }

    async bulkDeleteShowWithIgnoreTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const response = await this.#bulkDelete(show.Id, false, MarkerEnum.All, [show.Season1.Episode1.Marker1.Id, show.Season1.Episode2.Marker1.Id]);
        let length = (response && response.markers) ? response.markers.length : undefined;
        TestHelpers.verify(length === 2, `Expected bulk delete ignore list of 2 to return marker array of length 2, found ${length}`);
        length = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(length === 3, `Expected 3 deleted markers, found ${length}`);

        for (const testMarker of [show.Season1.Episode2.Marker2, show.Season2.Episode1.Marker1, show.Season1.Episode2.Marker3]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        }

        for (const testMarker of [show.Season1.Episode1.Marker1, show.Season1.Episode2.Marker1]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
        }
    }

    async bulkDeleteIntroTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const response = await this.#bulkDelete(show.Id, false /*dryRun*/, MarkerEnum.Intro);
        let length = response && response.markers && response.markers.length;
        TestHelpers.verify(length === 2, `Expected bulk delete of intros to ignore 2 credits, found ${length}.`);
        for (const marker of response.markers) {
            TestHelpers.verify(marker.markerType === MarkerType.Credits, `Only expected credits remain, found ${marker.markerType}.`);
        }

        length = response && response.deletedMarkers && response.deletedMarkers.length;
        TestHelpers.verify(length === 3, `Expected bulk delete of intros to delete 3 intros, found ${length}.`);
        for (const marker of response.deletedMarkers) {
            TestHelpers.verify(marker.markerType === MarkerType.Intro, `Only expected intros to be deleted, found ${marker.markerType}.`);
        }

        for (const testMarker of [show.Season1.Episode1.Marker1, show.Season1.Episode2.Marker1, show.Season2.Episode1.Marker1]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        }

        for (const testMarker of [show.Season1.Episode2.Marker2, show.Season1.Episode2.Marker3]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
        }
    }

    async bulkDeleteCreditsTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const response = await this.#bulkDelete(show.Id, false /*dryRun*/, MarkerEnum.Credits);
        let length = response && response.markers && response.markers.length;
        TestHelpers.verify(length === 3, `Expected bulk delete of credits to ignore 3 intros, found ${length}.`);
        for (const marker of response.markers) {
            TestHelpers.verify(marker.markerType === MarkerType.Intro, `Only expected intros to remain, found ${marker.markerType}.`);
        }

        length = response && response.deletedMarkers && response.deletedMarkers.length;
        TestHelpers.verify(length === 2, `Expected bulk delete of credits to delete 2 credits, found ${length}.`);
        for (const marker of response.deletedMarkers) {
            TestHelpers.verify(marker.markerType === MarkerType.Credits, `Only expected credits to be deleted, found ${marker.markerType}.`);
        }

        for (const testMarker of [show.Season1.Episode1.Marker1, show.Season1.Episode2.Marker1, show.Season2.Episode1.Marker1]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
        }

        for (const testMarker of [show.Season1.Episode2.Marker2, show.Season1.Episode2.Marker3]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, true /*isDeleted*/);
        }
    }

    /**
     * Bulk delete on a movie metadata id should be rejected (movies aren't supported by bulk operations). */
    async bulkDeleteOnMovieRejectedTest() {
        const movieId = TestBase.DefaultMetadata.Movie2.Id;
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#bulkDelete(movieId, false /*dryRun*/, MarkerEnum.All, [], true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'bulk_delete on a movie');

        // The movie's markers should remain intact.
        const markerMap = await this.send(PostCommands.Query, { keys : movieId });
        const markers = markerMap[movieId] || [];
        TestHelpers.verify(markers.length === 4,
            `Expected all 4 Movie2 markers to remain intact after rejected bulk_delete, found ${markers.length}.`);
    }

    /**
     * Bulk delete with an ignore list that covers every marker should result in no deletes. */
    async bulkDeleteWithEmptyIgnoreNoOpTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const ignored = [
            show.Season1.Episode1.Marker1.Id,
            show.Season1.Episode2.Marker1.Id,
            show.Season1.Episode2.Marker2.Id,
            show.Season1.Episode2.Marker3.Id,
            show.Season2.Episode1.Marker1.Id,
        ];

        const response = await this.#bulkDelete(show.Id, false /*dryRun*/, MarkerEnum.All, ignored);
        const deletedLength = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(deletedLength === 0,
            `Expected 0 deletions when all markers are in the ignore list, found ${deletedLength}.`);

        // Verify every marker still exists.
        for (const testMarker of ignored) {
            TestHelpers.validateMarker({ id : testMarker }, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
        }
    }

    /**
     * Bulk delete of ad markers (commercial type): none exist in seeded TV data, so the operation
     * should be a no-op even with TV metadata. */
    async bulkDeleteAdMarkersDoesNotTouchIntroOrCreditsTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const response = await this.#bulkDelete(show.Id, false /*dryRun*/, MarkerEnum.Ad);
        const deletedLength = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(deletedLength === 0,
            `Expected 0 ad-marker deletions (no ads seeded in TV data), found ${deletedLength}.`);

        // Verify all intro/credits markers remain.
        for (const testMarker of [
            show.Season1.Episode1.Marker1,
            show.Season1.Episode2.Marker1,
            show.Season1.Episode2.Marker2,
            show.Season1.Episode2.Marker3,
            show.Season2.Episode1.Marker1,
        ]) {
            TestHelpers.validateMarker({ id : testMarker.Id }, null, null, null, null, null, null, null, null, this.testDb, false /*isDeleted*/);
        }
    }

    /**
     * Dry-run bulk_delete should not actually delete any markers. Verifies via direct DB query. */
    async bulkDeleteDryRunDoesNotModifyDbTest() {
        const show = TestBase.DefaultMetadata.Show3;

        const beforeRows = this.testDb.all(`SELECT id FROM taggings WHERE tag_id=1;`);
        const beforeIds = new Set(beforeRows.map(r => r.id));

        await this.#bulkDelete(show.Id, true /*dryRun*/);

        const afterRows = this.testDb.all(`SELECT id FROM taggings WHERE tag_id=1;`);
        const afterIds = new Set(afterRows.map(r => r.id));

        TestHelpers.verify(beforeIds.size === afterIds.size,
            `Expected dry-run to not change marker count (before=${beforeIds.size}, after=${afterIds.size}).`);
        for (const id of beforeIds) {
            TestHelpers.verify(afterIds.has(id),
                `Expected marker ${id} to remain after dry-run.`);
        }
    }

    /**
     * Bulk delete on an episode with no markers should be a clean no-op (no error, 0 deletions). */
    async bulkDeleteEpisodeWithNoMarkersIsNoOpTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1; // No seeded markers
        const response = await this.#bulkDelete(episode.Id, false /*dryRun*/);
        const deletedLength = response.deletedMarkers ? response.deletedMarkers.length : undefined;
        TestHelpers.verify(deletedLength === 0,
            `Expected 0 deletions for marker-less episode, found ${deletedLength}.`);
    }

    /**
     * A dry run returns every marker for the item, so it should also return episode data for every
     * marker's episode, even ones that don't match applyTo or are in the ignore list. */
    async dryRunEpisodeDataForNonMatchingMarkersTest() {
        const show = TestBase.DefaultMetadata.Show3;
        // Only S1E2 has credits, and S1E1's intro is ignored, so S1E1/S2E1 only have markers that won't be deleted.
        const response = await this.#bulkDelete(show.Id, true /*dryRun*/, MarkerEnum.Credits, [show.Season1.Episode1.Marker1.Id]);
        const length = response?.markers?.length;
        TestHelpers.verify(length === 5, `Expected 5 markers in dry run, found ${length}`);
        for (const marker of response.markers) {
            TestHelpers.verify(response.episodeData?.[marker.parentId],
                `Expected dry run to have episode data for ${marker.parentId} (marker ${marker.id}), didn't find any.`);
        }

        const episodeCount = Object.keys(response.episodeData).length;
        TestHelpers.verify(episodeCount === 3, `Expected data for 3 episodes, found ${episodeCount}.`);
    }

    /**
     * A dry run on an item without any markers shouldn't try to look up episode data for an empty list. */
    async dryRunNothingToDeleteSkipsEpisodeQueryTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1; // No seeded markers
        BaseLog.reset();
        using _expectNoWarn = new ExpectLog(ConsoleLog.Level.Warn, 0);
        const response = await this.#bulkDelete(episode.Id, true /*dryRun*/);
        const length = response?.markers?.length;
        TestHelpers.verify(length === 0, `Expected 0 markers in dry run, found ${length}`);
        const episodeCount = Object.keys(response.episodeData ?? { invalid : true }).length;
        TestHelpers.verify(episodeCount === 0, `Expected no episode data, found ${episodeCount}.`);
    }

    /**
     * @param {number} id
     * @param {boolean} dryRun
     * @param {number} applyTo
     * @param {number[]} [ignored=[]]
     * @param {boolean} raw
     * @returns {Promise<{
     *               markers: SerializedMarkerData,
     *               deletedMarkers: SerializedMarkerData[],
     *               episodeData?: SerializedEpisodeData[]}>}
     */
    #bulkDelete(id, dryRun, applyTo=MarkerEnum.All, ignored=[], raw=false) {
        return this.send(PostCommands.BulkDelete, {
            id : id,
            dryRun : dryRun ? 1 : 0,
            applyTo : applyTo,
            ignored : ignored.join(','),
        }, raw);
    }
}

export default BulkDeleteTest;
