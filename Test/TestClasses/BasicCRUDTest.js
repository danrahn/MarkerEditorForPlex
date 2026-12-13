import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { BulkMarkerResolveType } from '../../Shared/PlexTypes.js';
import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PlexQueries } from '../../Server/PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';

/**
 * Integration test for basic Create, Update, and Delete operations.
 * No (R)enaming to do, but CRUD sounds better than CUD. */
class BasicCRUD extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.testSingleAdd,
            this.testSingleCreditAdd,
            this.testSingleFinalCreditAdd,
            this.testSingleAdAdd,
            this.testSingleMovieAdd,
            this.testSingleMovieCreditsAdd,
            this.testSingleMovieFinalCreditsAdd,
            this.testSingleMovieAdAdd,
            this.testAddFlippedStartAndEnd,
            this.testNegativeStart,
            this.testEqualStartAndEnd,
            this.testAddToSeason,
            this.testAddToShow,
            this.testAddToMusic,
            this.testSingleEdit,
            this.testSingleEditMakeCredit,
            this.testSingleEditMakeFinalCredit,
            this.testSingleMovieEdit,
            this.testSingleMovieCreditsEdit,
            this.testSingleMovieFinalCreditsEdit,
            this.testSingleMovieAdEdit,
            this.testMarkerTypeEdit,
            this.testEditOfNonexistentMarker,
            this.testEditOfFinalIntroMarker,
            this.testEditFlippedStartAndEnd,
            this.testSingleDelete,
            this.testSingleCreditsDelete,
            this.testSingleFinalCreditsDelete,
            this.testSingleAdDelete,
            this.testSingleMovieDelete,
            this.testSingleMovieCreditsDelete,
            this.testSingleMovieFinalCreditsDelete,
            this.testDeleteOfNonexistentMarker,
            this.testAddWritesExtraDataToOwnMediaParts,
            this.testPlaceholderMarkerRowsAreIgnored,
            this.testNonNumericParametersNotAdded,
        ];
    }

    className() { return 'BasicCRUD'; }

    /**
     * Test adding a single marker to an episode that has no existing markers. */
    async testSingleAdd() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        await this.#testSingleAdd(episodeId, 0, 1000, show.Id, show.Season1.Id, 'intro', false /*final*/);
    }

    /**
     * Test adding a single non-final credit marker to an episode that has no existing markers. */
    async testSingleCreditAdd() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        await this.#testSingleAdd(episodeId, 45000, 50000, show.Id, show.Season1.Id, 'credits', false /*final*/);
    }

    /**
     * Test adding a single final credit marker to an episode that has no existing markers. */
    async testSingleFinalCreditAdd() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        await this.#testSingleAdd(episodeId, 45000, 50000, show.Id, show.Season1.Id, 'credits', true /*final*/);
    }

    /**
     * Test adding a single ad marker to an episode that has no existing markers. */
    async testSingleAdAdd() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        await this.#testSingleAdd(episodeId, 45000, 50000, show.Id, show.Season1.Id, 'commercial', false /*final*/);
    }

    /**
     * Add a single intro marker to a movie that has no markers. */
    async testSingleMovieAdd() {
        const movie = TestBase.DefaultMetadata.Movie1;
        await this.#testSingleAdd(movie.Id, 0, 1000, -1, -1, 'intro', false /*final*/);
    }

    /**
     * Add a single non-final credits marker to a movie that has no markers. */
    async testSingleMovieCreditsAdd() {
        const movie = TestBase.DefaultMetadata.Movie1;
        await this.#testSingleAdd(movie.Id, 40000, 50000, -1, -1, 'credits', false /*final*/);
    }

    /**
     * Add a single final credits marker to a movie that has no markers. */
    async testSingleMovieFinalCreditsAdd() {
        const movie = TestBase.DefaultMetadata.Movie1;
        await this.#testSingleAdd(movie.Id, 45000, 60000, -1, -1, 'credits', true /*final*/);
    }

    /**
     * Add a single ad marker to a movie that has no markers. */
    async testSingleMovieAdAdd() {
        const movie = TestBase.DefaultMetadata.Movie1;
        await this.#testSingleAdd(movie.Id, 45000, 60000, -1, -1, 'commercial', false /*final*/);
    }

    /**
     * Test adding a single marker to an item that has no existing markers.
     * @param {number} id metadata id of the item
     * @param {number} start
     * @param {number} end
     * @param {number} showId -1 for movies
     * @param {number} seasonId -1 for movies
     * @param {string} markerType
     * @param {boolean} final */
    async #testSingleAdd(id, start, end, showId, seasonId, markerType='intro', final=false) {
        const marker = await this.addMarker(id, start, end, markerType, final);
        return TestHelpers.validateMarker(marker, markerType, id, seasonId, showId, start, end, 0 /*expectedIndex*/, final, this.testDb);
    }

    /**
     * Ensure attempting to add a marker with a start time greater than the end time fails.
     * It'd be interesting if flipped markers would allow us to seek back in time though, if
     * someone wanted to do that for whatever reason. */
    testAddFlippedStartAndEnd() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        return this.#flippedTestHelper('add', () => this.addMarkerRaw(episodeId, 1000, 0, 'intro', false /*final*/));
    }

    /**
     * Ensure attempting to add a marker with a negative index fails. */
    async testNegativeStart() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const show = TestBase.DefaultMetadata.Show1;
        const response = await this.addMarkerRaw(show.Season1.Episode1.Id, -1, 10000);

        return TestHelpers.verifyBadRequest(response, 'add with negative startMs');
    }

    /**
     * A marker can't have the same start and end time. */
    async testEqualStartAndEnd() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const show = TestBase.DefaultMetadata.Show1;
        const response = await this.addMarkerRaw(show.Season1.Episode1.Id, 10000, 10000);

        return TestHelpers.verifyBadRequest(response, 'add with equal startMs and endMs');
    }

    /**
     * Ensure attempting to add a marker to a season fails. */
    testAddToSeason() {
        return this.#addToWrongMetadataType(TestBase.DefaultMetadata.Show1.Season1.Id);
    }

    /**
     * Ensure attempting to add a marker to a show fails. */
    testAddToShow() {
        return this.#addToWrongMetadataType(TestBase.DefaultMetadata.Show1.Id);
    }

    /**
     * Ensure attempting to a dd a marker to an artist/album/track fails. */
    async testAddToMusic() {
        await this.#addToWrongMetadataType(200 /*Artist1*/);
        await this.#addToWrongMetadataType(201 /*Album1*/);
        await this.#addToWrongMetadataType(202 /*Track1*/);
    }

    /**
     * Helper that tries to add a marker to an item with the given metadataId,
     * which isn't an episode. */
    async #addToWrongMetadataType(metadataId) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.addMarkerRaw(metadataId, 0, 10000);

        return TestHelpers.verifyBadRequest(response);
    }

    /**
     * Test editing an existing marker for a single episode. */
    testSingleEdit() {
        // With default config, taggings id 1 is a marker from 15 to 45 seconds.
        const show = TestBase.DefaultMetadata.Show1;
        const episode = show.Season1.Episode2;
        return this.#testSingleEdit(episode.Marker1.Id, 14000, 46000, episode.Id, show.Season1.Id, show.Id, 'intro', false /*final*/);
    }

    /**
     * Test editing an existing credits marker for a single episode. */
    testSingleEditMakeCredit() {
        const show = TestBase.DefaultMetadata.Show1;
        const episode = show.Season1.Episode2;
        return this.#testSingleEdit(episode.Marker1.Id, 45000, 55000, episode.Id, show.Season1.Id, show.Id, 'credits', false /*final*/);
    }

    /**
     * Test editing an existing final credits marker for a single episode. */
    testSingleEditMakeFinalCredit() {
        const show = TestBase.DefaultMetadata.Show1;
        const episode = show.Season1.Episode2;
        return this.#testSingleEdit(episode.Marker1.Id, 45000, 60000, episode.Id, show.Season1.Id, show.Id, 'credits', true /*final*/);
    }

    /**
     * Test editing an existing marker for a single movie. */
    testSingleMovieEdit() {
        const movie = TestBase.DefaultMetadata.Movie3;
        return this.#testSingleEdit(movie.Marker1.Id, 14000, 46000, movie.Id, -1, -1, 'intro', false /*final*/);
    }

    /**
     * Test editing an existing credits marker for a single movie. */
    testSingleMovieCreditsEdit() {
        const movie = TestBase.DefaultMetadata.Movie2;
        return this.#testSingleEdit(movie.Marker2.Id, 45000, 54000, movie.Id, -1, -1, 'credits', false /*final*/, 1 /*expectedIndex*/);
    }

    /**
     * Test editing an existing final credits marker for a single movie. */
    testSingleMovieFinalCreditsEdit() {
        const movie = TestBase.DefaultMetadata.Movie2;
        return this.#testSingleEdit(movie.Marker3.Id, 46000, 60000, movie.Id, -1, -1, 'credits', true /*final*/, 2 /*expectedIndex*/);
    }

    testSingleMovieAdEdit() {
        const movie = TestBase.DefaultMetadata.Movie2;
        return this.#testSingleEdit(movie.Marker4.Id, 65000, 95000, movie.Id, -1, -1, 'commercial', false /*final*/, 3 /*expectedIndex*/);
    }

    /**
     * Test editing an existing marker between different marker types for a single movie. */
    async testMarkerTypeEdit() {
        const movie = TestBase.DefaultMetadata.Movie3;
        await this.#testSingleEdit(movie.Marker1.Id, 45000, 60000, movie.Id, -1, -1, 'credits', true /*final*/);
        await this.#testSingleEdit(movie.Marker1.Id, 10000, 20000, movie.Id, -1, -1, 'intro', false /*final*/);
        await this.#testSingleEdit(movie.Marker1.Id, 10000, 20000, movie.Id, -1, -1, 'commercial', false /*final*/);
        await this.#testSingleEdit(movie.Marker1.Id, 45000, 55000, movie.Id, -1, -1, 'credits', false /*final*/);
    }

    /**
     * Test editing a single marker of an item.
     * @param {number} markerId
     * @param {number} start
     * @param {number} end
     * @param {number} parentId
     * @param {number} seasonId -1 for movies
     * @param {number} showId -1 for movies
     * @param {string} markerType
     * @param {boolean} final */
    async #testSingleEdit(markerId, start, end, parentId, seasonId, showId, markerType='intro', final=false, index=0) {
        const marker = await this.editMarker(markerId, start, end, markerType, final);
        return TestHelpers.validateMarker(
            marker,
            markerType,
            parentId,
            seasonId,
            showId,
            start,
            end,
            index,
            final,
            this.testDb);
    }

    /**
     * Ensure we fail if we attempt to edit a marker that doesn't exist. */
    async testEditOfNonexistentMarker() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        /* MarkerId of 100 = arbitrary bad value */
        const response = await this.editMarkerRaw(100, 0, 10000, 'intro', false /*final*/);

        return TestHelpers.verifyBadRequest(response, 'edit of nonexistent marker');
    }

    /**
     * Ensure that if we try to mark an intro marker final, we still edit it, but don't mark it final. */
    async testEditOfFinalIntroMarker() {
        const show = TestBase.DefaultMetadata.Show1;
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Warn);
        const marker = await this.editMarker(show.Season1.Episode2.Marker1.Id, 14000, 46000, 'intro', true /*final*/);

        return TestHelpers.validateMarker(marker,
            'intro' /*expectedType*/,
            show.Season1.Episode2.Id,
            show.Season1.Id,
            show.Id,
            14000 /*expectedStart*/,
            46000 /*expectedEnd*/,
            0 /*expectedIndex*/,
            false /*expectedFinal*/,
            this.testDb);
    }

    /**
     * Ensure we fail to edit a marker to have a start time greater than the end time. */
    testEditFlippedStartAndEnd() {
        const markerId = TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1.Id;
        return this.#flippedTestHelper('edit', () => this.editMarkerRaw(markerId, 10000, 0, 'intro', false /*final*/));
    }

    /**
     * Test deleting a single marker from an episode. */
    testSingleDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Show1.Season1.Episode2.Marker1);
    }

    /**
     * Test deleting a single credits marker from an episode. */
    testSingleCreditsDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Show3.Season1.Episode2.Marker2);
    }

    /**
     * Test deleting a single final credits marker from an episode. */
    testSingleFinalCreditsDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Show3.Season1.Episode2.Marker3);
    }

    /**
     * Test deleting a single commercial marker from a movie. */
    testSingleAdDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Movie2.Marker4);
    }

    /**
     * Test deleting a single marker from a movie. */
    testSingleMovieDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Movie3.Marker1);
    }

    /**
     * Test deleting a single credits marker from a movie. */
    testSingleMovieCreditsDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Movie2.Marker2);
    }

    /**
     * Test deleting a single final credits marker from a movie. */
    testSingleMovieFinalCreditsDelete() {
        return this.#testSingleDelete(TestBase.DefaultMetadata.Movie2.Marker3);
    }

    /**
     * Ensure we fail if we attempt to delete a marker that doesn't exist. */
    async testDeleteOfNonexistentMarker() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.DeleteMarker, {
            id : 100, /* arbitrary bad value */
        }, true /*raw*/);

        return TestHelpers.verifyBadRequest(response, 'delete of nonexistent marker');
    }

    /**
     * With writeExtraData enabled, adding a marker should update media_parts.extra_data for that
     * item's media parts, and nothing else. */
    async testAddWritesExtraDataToOwnMediaParts() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const restoreLegacyExtraData = this.useModernExtraData();
        const baseExtraData = this.testDb.get('SELECT extra_data FROM media_parts LIMIT 1;').extra_data;
        const ownParts = new Set(this.testDb.all(`SELECT mp.id FROM media_parts mp
            INNER JOIN media_items mi ON mp.media_item_id=mi.id WHERE mi.metadata_item_id=?;`, [episodeId]).map(row => row.id));
        TestHelpers.verify(ownParts.size > 0, 'Expected test episode to have media parts.');

        const config = await this.send(PostCommands.GetConfig);
        const originalValue = config.writeExtraData.value;
        config.writeExtraData.value = true;
        const setResult = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        try {
            TestHelpers.verify(setResult.success && setResult.config.writeExtraData.value === true,
                `Expected writeExtraData to be enabled, found ${JSON.stringify(setResult.config?.writeExtraData)}.`);

            await this.addMarker(episodeId, 1000, 5000, 'intro');

            for (const part of this.testDb.all('SELECT id, extra_data FROM media_parts;')) {
                const hasIntro = part.extra_data.includes('pv:intros');
                if (ownParts.has(part.id)) {
                    TestHelpers.verify(hasIntro, `Expected media part ${part.id} to have intro data, found ${part.extra_data}.`);
                } else {
                    TestHelpers.verify(part.extra_data === baseExtraData,
                        `Expected unrelated media part ${part.id} to be untouched, found ${part.extra_data}.`);
                }
            }
        } finally {
            const resetConfig = await this.send(PostCommands.GetConfig);
            resetConfig.writeExtraData.value = originalValue;
            await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(resetConfig) });
            restoreLegacyExtraData();
        }
    }

    /**
     * Plex can add rows with the marker tag that don't have a type or timestamps. They shouldn't be treated
     * as markers, which used to prevent adding or moving a marker to the very start of an item. */
    async testPlaceholderMarkerRowsAreIgnored() {
        const show = TestBase.DefaultMetadata.Show1;
        const episodeId = show.Season1.Episode1.Id;
        this.testDb.run(`INSERT INTO taggings (metadata_item_id, tag_id, "index", text, created_at, extra_data)
            VALUES (?, 1, 0, '', (strftime('%s','now')), '{"url":""}');`, [episodeId]);
        const placeholderId = this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;

        const marker = await this.addMarker(episodeId, 0, 5000, 'intro');
        TestHelpers.verify(marker.start === 0 && marker.end === 5000 && marker.index === 0,
            `Expected a marker at the start of the episode, found ${JSON.stringify(marker)}.`);

        // Move it away from the start, and back again.
        await this.editMarker(marker.id, 1000, 5000, 'intro');
        const edited = await this.editMarker(marker.id, 0, 6000, 'intro');
        TestHelpers.verify(edited.start === 0 && edited.end === 6000, `Unexpected marker after edit: ${JSON.stringify(edited)}.`);

        // A bulk add that merges with existing markers shouldn't turn the placeholder into a marker either.
        const episode3Id = show.Season1.Episode3.Id;
        this.testDb.run(`INSERT INTO taggings (metadata_item_id, tag_id, "index", text, created_at, extra_data)
            VALUES (?, 1, 0, '', (strftime('%s','now')), '{"url":""}');`, [episode3Id]);
        const bulkAdd = await this.send(PostCommands.BulkAdd, {
            id : episode3Id, start : 0, end : 4000, type : 'intro', resolveType : BulkMarkerResolveType.Merge, ignored : '' });
        TestHelpers.verify(bulkAdd.applied, 'Expected bulk add to be applied.');

        for (const id of [episodeId, episode3Id]) {
            const markers = (await this.send(PostCommands.Query, { keys : id }))[id];
            TestHelpers.verify(markers.length === 1, `Expected 1 marker for ${id}, found ${markers.length}.`);
            const extended = await this.send(PostCommands.FullQuery, { id });
            TestHelpers.verify(extended.markers.length === 1,
                `Expected 1 marker in the full query for ${id}, found ${extended.markers.length}.`);
            TestHelpers.verify(extended.markers[0].markerType === 'intro' && extended.markers[0].start === 0,
                `Unexpected marker for ${id}: ${JSON.stringify(extended.markers[0])}.`);
        }

        const placeholders = this.testDb.all(`SELECT id, text, time_offset, end_time_offset, "index" FROM taggings WHERE text='';`);
        TestHelpers.verify(placeholders.length === 2, `Expected both placeholder rows to still exist, found ${placeholders.length}.`);
        for (const placeholder of placeholders) {
            TestHelpers.verify(placeholder.time_offset === null && placeholder.end_time_offset === null && placeholder.index === 0,
                `Expected the placeholder row to be untouched, found ${JSON.stringify(placeholder)}.`);
        }

        TestHelpers.verify(placeholders.some(p => p.id === placeholderId), 'Expected the original placeholder row to still exist.');
    }

    /**
     * Commands validate their own parameters, but ensure we never write a marker with non-numeric
     * timestamps to the Plex database, even if something unexpected makes it past that validation. */
    testNonNumericParametersNotAdded() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const markerCount = () => this.testDb.get('SELECT COUNT(*) AS count FROM taggings;').count;
        const initialCount = markerCount();
        for (const bad of ['5abc', '', null, undefined, NaN, Infinity, true]) {
            for (const [start, end] of [[bad, 10000], [1000, bad]]) {
                using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
                let threw = false;
                try {
                    PlexQueries.addMarker(episodeId, start, end, 'intro', 0 /*final*/);
                } catch {
                    threw = true;
                }

                TestHelpers.verify(threw, `Expected adding a marker from '${start}' to '${end}' to fail.`);
                TestHelpers.verify(markerCount() === initialCount, `Expected no marker to be added from '${start}' to '${end}'.`);
            }
        }

        // 0 (and -0) are valid.
        PlexQueries.addMarker(episodeId, -0, 10000, 'intro', 0 /*final*/);
        TestHelpers.verify(markerCount() === initialCount + 1, `Expected a marker that starts at 0 to be added.`);
    }

    /**
     * Small helper that tests start > end requests for adding and editing markers. Requests are otherwise valid,
     * so make sure they're rejected because of the flipped timestamps, and that no markers were changed.
     * @param {string} endpoint
     * @param {() => Promise<Response>} sendRequest */
    async #flippedTestHelper(endpoint, sendRequest) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const markerQuery = 'SELECT * FROM taggings ORDER BY id;';
        const markersBefore = JSON.stringify(this.testDb.all(markerQuery));
        const response = await sendRequest();
        const testCase = `${endpoint} with startMs greater than endMs`;
        TestHelpers.verify(response.status === 400, `Expected ${testCase} to return 400, got ${response.status}.`);
        const error = (await response.json()).Error;
        TestHelpers.verify(/Start time \(\d+\) must be less than end time \(\d+\)\.$/.test(error),
            `Expected ${testCase} to fail because of the flipped timestamps, got "${error}".`);
        TestHelpers.verify(JSON.stringify(this.testDb.all(markerQuery)) === markersBefore,
            `Expected ${testCase} to leave existing markers unchanged.`);
    }

    /**
     * Helper to verify that the given DefaultMetadata Marker was deleted.
     * @param {{Id: number, Start: number, End: number, Index: number, Type: string, Final: boolean}} toDelete */
    async #testSingleDelete(toDelete) {
        const marker = await this.send(PostCommands.DeleteMarker, { id : toDelete.Id });
        return TestHelpers.validateMarker(
            marker,
            toDelete.Type,
            null, null, null, // parent/season/show
            toDelete.Start,
            toDelete.End,
            toDelete.Index,
            toDelete.Final,
            this.testDb,
            true /*isDeleted*/);
    }
}

export default BasicCRUD;
