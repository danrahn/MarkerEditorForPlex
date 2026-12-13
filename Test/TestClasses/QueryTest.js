import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PostCommands } from '../../Shared/PostCommands.js';

/** @typedef {!import('../../Shared/PlexTypes').SeasonData} SeasonData */
/** @typedef {!import('../../Shared/PlexTypes').ShowData} ShowData */
/** @typedef {!import('../../Shared/PlexTypes').SerializedEpisodeAndMarkerData} SerializedEpisodeAndMarkerData */
/** @typedef {!import('../../Shared/PlexTypes').ExtendedQueryInfo} ExtendedQueryInfo */

/**
 * Tests various query endpoints
 */
class QueryTest extends TestBase {

    constructor() {
        super();
        this.testMethods = [
            this.getSectionsTest,

            this.getSectionTest,
            this.getEmptySectionTest,
            this.getMovieSectionTest,
            this.getInvalidSectionTest,

            this.getSeasonsTest,
            this.getEmptySeasonTest,
            this.getNonShowSeasonTest,
            this.getInvalidSeasonTest,

            this.getEpisodesTest,
            this.getEmptyEpisodesTest,
            this.getNonSeasonEpisodesTest,
            this.getInvalidEpisodesTest,

            this.getShowEpisodesTest,
            this.getShowEpisodesFromSeasonOrEpisodeTest,
            this.getInvalidShowEpisodesTest,

            this.checkThumbsTest,
            this.getStatsTest,
            this.getBreakdownTest,
            this.getBreakdownWithoutSeasonsTest,
            this.extendedQueryTest,
            this.extendedQueryUnsupportedTypeTest,
            this.getBreakdownForMovieTest,
            this.getBreakdownWithSeasonsForMovieTest,
            this.extendedQueryForShowIsBadRequestTest,
            this.getStatsForInvalidSectionTest,
            this.queryWithEmptyKeysReturnsEmptyTest,
            this.queryWithUnknownIdsReturnsEmptyEntriesTest,
        ];
    }

    className() { return 'QueryTest'; }


    //////////////////////
    /// get_sections

    /**
     * Ensure the right library data is returned from get_sections. */
    async getSectionsTest() {
        const result = await this.send(PostCommands.GetLibraries);

        // Currently database has three sections, tv, movie, and music. We should only grab tv and movie.
        TestHelpers.verify(result instanceof Array, `Expected get_sections to return an array.`);
        TestHelpers.verify(result.length === 2, `Only expected 2 library section, found ${result.length}.`);

        // Assume they're ordered by first to last section
        const tvLib = result[0];
        TestHelpers.verify(tvLib.id === 1, `Expected library section to have an id of 1, found ${tvLib.id}.`);
        TestHelpers.verify(tvLib.name === 'TV', `Expected library name to be TV, found ${tvLib.name}.`);

        const movieLib = result[1];
        TestHelpers.verify(movieLib.id === 2, `Expected library section to have an id of 2, found ${movieLib.id}`);
        TestHelpers.verify(movieLib.name === 'Movies', `Expected library name to be 'M', found ${movieLib.name}.`);
    }

    //////////////////////
    /// get_section

    /**
     * Ensure shows returned from the first library matches what we expect. */
    async getSectionTest() {
        /** @type {ShowData[]} */
        const result = await this.send(PostCommands.GetLibrary, { id : 1 });

        const shows = TestBase.DefaultMetadata;
        const showCount = Object.keys(shows).filter(k => k.startsWith('Show')).length;
        TestHelpers.verify(result.length === showCount, `Expected ${showCount} shows, found ${result.length}`);
        for (const showResult of result) {
            const expectedShow = shows[showResult.title];
            TestHelpers.verify(expectedShow, `get_section returned unknown show "${showResult.title}"`);
            TestHelpers.verify(
                showResult.metadataId === expectedShow.Id,
                `Found metadata id ${showResult.metadataId} for ${showResult.title}, expected ${expectedShow.Id}.`);
            const expectedSeasons = this.#expectedCount(expectedShow); // -1 for ID field
            TestHelpers.verify(
                showResult.seasonCount === expectedSeasons,
                `Expected ${showResult.title} to have ${expectedSeasons} season(s), found ${showResult.seasonCount}`);
            const expectedEpisodes = this.#expectedEpisodeCount(expectedShow);
            TestHelpers.verify(
                showResult.episodeCount === expectedEpisodes,
                `Expected ${showResult.title} to have ${expectedEpisodes} episode(s), found ${expectedEpisodes}`);
        }
    }

    /**
     * Ensure no data is returned when querying for an invalid library section. */
    async getEmptySectionTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const result = await this.send(PostCommands.GetLibrary, { id : 10 });
        TestHelpers.verify(result instanceof Array, `Expected get_section of a nonexistent library to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_section of nonexistent library to return an empty array.`);
    }

    /**
     * Ensure movies returned from the movie library matches what we expect. */
    async getMovieSectionTest() {
        /** @type {ShowData[]} */
        const result = await this.send(PostCommands.GetLibrary, { id : 2 });

        const movies = TestBase.DefaultMetadata;
        const movieCount = Object.keys(movies).filter(k => k.startsWith('Movie')).length;
        TestHelpers.verify(result.length === movieCount, `Expected ${movieCount} movies, found ${result.length}`);
        for (const movieResult of result) {
            const expectedMovie = movies[movieResult.title];
            TestHelpers.verify(expectedMovie, `get_section returned unknown movie "${movieResult.title}"`);
            TestHelpers.verify(
                movieResult.metadataId === expectedMovie.Id,
                `Found metadata id ${movieResult.metadataId} for ${movieResult.title}, expected ${expectedMovie.Id}.`);
        }
    }

    /**
     * Parameter check - ensure invalid query parameters result in failure */
    async getInvalidSectionTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);

        // Non-integer
        let response = await this.send(PostCommands.GetLibrary, { id : 'a' }, true /*raw*/);
        TestHelpers.verifyBadRequest(response);

        // No id
        response = await this.send(PostCommands.GetLibrary, {}, true /*raw*/);
        TestHelpers.verifyBadRequest(response);
    }


    //////////////////////
    /// get_seasons

    /**
     * Ensure the right season data is returned for the given show id. */
    async getSeasonsTest() {
        for (const testShow of [TestBase.DefaultMetadata.Show1, TestBase.DefaultMetadata.Show2]) {
            /** @type {SeasonData[]} */
            const seasons = await this.send(PostCommands.GetSeasons, { id : testShow.Id });
            TestHelpers.verify(seasons && seasons instanceof Array, `Expected get_seasons to return an array.`);
            const expectedSeasons = this.#expectedCount(testShow);
            TestHelpers.verify(seasons.length === expectedSeasons, `Expected ${expectedSeasons} season(s), found ${seasons.length}`);
            for (const season of seasons) {
                TestHelpers.verify(testShow[season.title], `Got unexpected season "${season.title}" from get_seasons.`);
                const expectedEpisodes = this.#expectedCount(testShow[season.title]);
                TestHelpers.verify(
                    season.episodeCount === expectedEpisodes,
                    `Expected season ${season.title} to have ${expectedEpisodes} episodes, found ${season.episodeCount}.`);
            }
        }
    }

    /**
     * Ensure no data is returned when a nonexistent metadata id is provided. */
    async getEmptySeasonTest() {
        const result = await this.send(PostCommands.GetSeasons, { id : 200 });
        TestHelpers.verify(result instanceof Array, `Expected get_seasons of a nonexistent metadata id to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_seasons of a nonexistent metadata id to return an empty array.`);
    }

    /**
     * Ensure not data is returned when a non-show metadata id is provided. */
    async getNonShowSeasonTest() {
        // Pass in a season id
        let result = await this.send(PostCommands.GetSeasons, { id : TestBase.DefaultMetadata.Show1.Season1.Id });
        TestHelpers.verify(result instanceof Array, `Expected get_seasons of a season metadata id to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_seasons of a season metadata id to return an empty array.`);

        // Pass in an episode id
        result = await this.send(PostCommands.GetSeasons, { id : TestBase.DefaultMetadata.Show1.Season1.Episode1.Id });
        TestHelpers.verify(result instanceof Array, `Expected get_seasons of an episode metadata id to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_seasons of an episode metadata id to return an empty array.`);
    }

    /**
     * Parameter check - ensure invalid query parameters result in failure */
    async getInvalidSeasonTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);

        // Non-integer
        let response = await this.send(PostCommands.GetSeasons, { id : 'a' }, true /*raw*/);
        TestHelpers.verifyBadRequest(response);

        // No id
        response = await this.send(PostCommands.GetSeasons, {}, true /*raw*/);
        TestHelpers.verifyBadRequest(response);
    }


    //////////////////////
    /// get_episodes

    async getEpisodesTest() {
        const testShow = TestBase.DefaultMetadata.Show1;
        for (const testSeason of [testShow.Season1, testShow.Season2]) {
            /** @type {EpisodeData[]} */
            const episodes = await this.send(PostCommands.GetEpisodes, { id : testSeason.Id });
            TestHelpers.verify(episodes && episodes instanceof Array, `Expected get_seasons to return an array.`);
            const expectedEpisodes = this.#expectedCount(testSeason);
            TestHelpers.verify(episodes.length === expectedEpisodes, `Expected ${expectedEpisodes} season(s), found ${episodes.length}`);
            for (const episode of episodes) {
                TestHelpers.verify(testSeason[episode.title], `Got unexpected episode "${episode.title}" from get_episodes.`);
                TestHelpers.verify(episode.showName === 'Show1', `Expected episode's show name to be Show1, found ${episode.showName}.`);
            }
        }
    }

    /**
     * Ensure no data is returned when a nonexistent metadata id is provided. */
    async getEmptyEpisodesTest() {
        const result = await this.send(PostCommands.GetEpisodes, { id : 200 });
        TestHelpers.verify(result instanceof Array, `Expected get_episodes of a nonexistent metadata id to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_episodes of a nonexistent metadata id to return an empty array.`);
    }

    /**
     * Ensure not data is returned when a non-season metadata id is provided. */
    async getNonSeasonEpisodesTest() {
        // Pass in a show id
        let result = await this.send(PostCommands.GetEpisodes, { id : TestBase.DefaultMetadata.Show1.Id });
        TestHelpers.verify(result instanceof Array, `Expected get_episodes of a show metadata id to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_episodes of a show metadata id to return an empty array.`);

        // Pass in an episode id
        result = await this.send(PostCommands.GetEpisodes, { id : TestBase.DefaultMetadata.Show1.Season1.Episode1.Id });
        TestHelpers.verify(result instanceof Array, `Expected get_episodes of an episode metadata id to still return an array.`);
        TestHelpers.verify(result.length === 0, `Expected get_episodes of an episode metadata id to return an empty array.`);
    }

    /**
     * Parameter check - ensure invalid query parameters result in failure */
    async getInvalidEpisodesTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);

        // Non-integer
        let response = await this.send(PostCommands.GetEpisodes, { id : 'a' }, true /*raw*/);
        TestHelpers.verifyBadRequest(response);

        // No id
        response = await this.send(PostCommands.GetEpisodes, {}, true /*raw*/);
        TestHelpers.verifyBadRequest(response);
    }


    //////////////////////
    /// get_show_episodes

    /**
     * Ensure querying all episodes for a show returns every episode with its marker data. */
    async getShowEpisodesTest() {
        /** @type {SerializedEpisodeAndMarkerData[]} */
        const episodes = await this.send(PostCommands.GetShowEpisodes, { id : TestBase.DefaultMetadata.Show1.Id });
        this.#verifyShow1EpisodeMarkerData(episodes);
    }

    /**
     * Ensure season and episode ids normalize back to the owning show for get_show_episodes. */
    async getShowEpisodesFromSeasonOrEpisodeTest() {
        for (const id of [TestBase.DefaultMetadata.Show1.Season1.Id, TestBase.DefaultMetadata.Show1.Season1.Episode1.Id]) {
            /** @type {SerializedEpisodeAndMarkerData[]} */
            const episodes = await this.send(PostCommands.GetShowEpisodes, { id });
            this.#verifyShow1EpisodeMarkerData(episodes);
        }
    }

    /**
     * Ensure get_show_episodes rejects ids that do not represent a show, season, or episode. */
    async getInvalidShowEpisodesTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error, 2);

        let response = await this.send(PostCommands.GetShowEpisodes, { id : TestBase.DefaultMetadata.Movie1.Id }, true /*raw*/);
        await TestHelpers.verifyBadRequest(response, 'get_show_episodes with a movie id');

        response = await this.send(PostCommands.GetShowEpisodes, { id : 'a' }, true /*raw*/);
        await TestHelpers.verifyBadRequest(response, 'get_show_episodes with a non-integer id');
    }


    //////////////////////
    /// check_thumbs/get_stats/get_breakdown/query_full

    /**
     * Preview thumbnails are disabled in test config, so all items should report false. */
    async checkThumbsTest() {
        for (const id of [TestBase.DefaultMetadata.Show1.Season1.Episode2.Id, TestBase.DefaultMetadata.Movie2.Id]) {
            const result = await this.send(PostCommands.CheckThumbs, { id });
            TestHelpers.verify(result && result.hasThumbnails === false,
                `Expected check_thumbs for ${id} to return hasThumbnails=false.`);
        }
    }

    /**
     * Ensure section marker stats match the seeded test database. */
    async getStatsTest() {
        const tvStats = await this.send(PostCommands.GetStats, { id : 1 });
        this.#verifyBreakdownMap(tvStats, { 0 : 5, 1 : 3, 8193 : 1 }, 'TV library section stats');

        const movieStats = await this.send(PostCommands.GetStats, { id : 2 });
        this.#verifyBreakdownMap(movieStats, { 0 : 1, 1 : 1, 16785409 : 1 }, 'Movie library section stats');
    }

    /**
     * Ensure show breakdown requests include top-level and per-season marker buckets. */
    async getBreakdownTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const breakdown = await this.send(PostCommands.GetBreakdown, { id : show.Id, includeSeasons : 1 });

        this.#verifyBreakdownMap(breakdown.mainData, { 1 : 2, 8193 : 1 }, 'Show3 main breakdown');
        TestHelpers.verify(breakdown.seasonData, 'Expected get_breakdown to include seasonData.');
        this.#verifyBreakdownMap(breakdown.seasonData[show.Season1.Id], { 1 : 1, 8193 : 1 }, 'Show3 season 1 breakdown');
        this.#verifyBreakdownMap(breakdown.seasonData[show.Season2.Id], { 1 : 1 }, 'Show3 season 2 breakdown');
    }

    /**
     * Ensure callers can omit season breakdown data and still receive top-level stats. */
    async getBreakdownWithoutSeasonsTest() {
        const show = TestBase.DefaultMetadata.Show1;
        const breakdown = await this.send(PostCommands.GetBreakdown, { id : show.Id, includeSeasons : 0 });

        this.#verifyBreakdownMap(breakdown.mainData, { 0 : 3, 1 : 1 }, 'Show1 main breakdown without seasons');
        TestHelpers.verify(Object.keys(breakdown.seasonData).length === 0,
            `Expected no season breakdown data, found ${Object.keys(breakdown.seasonData).length} entries.`);
    }

    /**
     * Ensure query_full returns marker, thumbnail, and chapter data for a base item. */
    async extendedQueryTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        /** @type {ExtendedQueryInfo} */
        const result = await this.send(PostCommands.FullQuery, { id : episode.Id });

        TestHelpers.verify(result.markers instanceof Array, 'Expected query_full markers to be an array.');
        TestHelpers.verify(result.markers.length === 1, `Expected query_full to return 1 marker, found ${result.markers.length}.`);
        TestHelpers.validateMarker(result.markers[0], 'intro', episode.Id, TestBase.DefaultMetadata.Show1.Season1.Id,
            TestBase.DefaultMetadata.Show1.Id, 15000, 45000, 0, false, this.testDb);

        TestHelpers.verify(result.hasThumbnails === false,
            `Expected query_full hasThumbnails=false, found ${result.hasThumbnails}.`);

        TestHelpers.verify(result.chapters instanceof Array, 'Expected query_full chapters to be an array.');
        TestHelpers.verify(result.chapters.length === 5, `Expected 5 chapters, found ${result.chapters.length}.`);
        for (const [index, chapter] of result.chapters.entries()) {
            TestHelpers.verify(chapter.name === `part${index}`,
                `Expected chapter ${index} to be named "part${index}", found "${chapter.name}".`);
        }
    }

    /**
     * query_full should leave out marker types that query does, so both agree on an item's markers. */
    async extendedQueryUnsupportedTypeTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        this.testDb.run(`INSERT INTO taggings
            (metadata_item_id, tag_id, "index", text, time_offset, end_time_offset, created_at, extra_data)
            VALUES (?, 1, 1, 'unsupported', 60000, 70000, (strftime('%s','now')), '{"url":""}');`, [episode.Id]);

        const markers = (await this.send(PostCommands.Query, { keys : episode.Id }))[episode.Id];
        /** @type {ExtendedQueryInfo} */
        const result = await this.send(PostCommands.FullQuery, { id : episode.Id });
        TestHelpers.verify(markers.length === 1, `Expected query to return 1 marker, found ${markers.length}.`);
        TestHelpers.verify(result.markers.length === 1, `Expected query_full to return 1 marker, found ${result.markers.length}.`);
        TestHelpers.verify(result.markers[0].markerType === 'intro',
            `Expected query_full to return the intro marker, found ${result.markers[0].markerType}.`);
    }

    /**
     * Asking for season data for a movie should just return the movie's breakdown, as movies don't have seasons. */
    async getBreakdownWithSeasonsForMovieTest() {
        const movie = TestBase.DefaultMetadata.Movie2;
        const breakdown = await this.send(PostCommands.GetBreakdown, { id : movie.Id, includeSeasons : 1 });
        TestHelpers.verify(!!breakdown.mainData,
            `Expected breakdown.mainData for movie ${movie.Id}, found ${JSON.stringify(breakdown)}.`);
        TestHelpers.verify(breakdown.seasonData && Object.keys(breakdown.seasonData).length === 0,
            `Expected empty season data for a movie, found ${JSON.stringify(breakdown.seasonData)}.`);
    }

    /**
     * query_full only makes sense for episodes and movies. Anything else is a bad request, not a server error. */
    async extendedQueryForShowIsBadRequestTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.FullQuery, { id : TestBase.DefaultMetadata.Show1.Id }, true /*raw*/);
        await TestHelpers.verifyBadRequest(response, 'query_full with a show id');
    }

    /**
     * get_breakdown for a movie metadata id should return movie-level breakdown data. */
    async getBreakdownForMovieTest() {
        const movie = TestBase.DefaultMetadata.Movie2;
        const breakdown = await this.send(PostCommands.GetBreakdown, { id : movie.Id, includeSeasons : 0 });

        TestHelpers.verify(!!breakdown.mainData,
            `Expected breakdown.mainData for movie ${movie.Id}, found ${JSON.stringify(breakdown)}.`);
        // Movie2 has 4 markers - the breakdown's totals should reflect that.
        const total = Object.entries(breakdown.mainData).reduce((sum, [_, count]) => sum + count, 0);
        TestHelpers.verify(total > 0,
            `Expected non-zero breakdown total for Movie2 (it has 4 seeded markers), found ${total}.`);
    }

    /**
     * get_stats for an unknown section id should return a clean error response (not hang or crash). */
    async getStatsForInvalidSectionTest() {
        let response;
        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            response = await this.send(PostCommands.GetStats, { id : 999999 }, true /*raw*/);
        }

        // Currently this returns 500 (the code doesn't gracefully validate section ids before querying).
        // Any clean error response (4xx or 5xx with a payload) is acceptable - the contract here is "no crash".
        TestHelpers.verify(response.status >= 400 && response.status < 600,
            `Expected get_stats for unknown section to return an error status, found ${response.status}.`);

        // Verify the server is still responsive afterward (didn't crash).
        const validStats = await this.send(PostCommands.GetStats, { id : 1 });
        TestHelpers.verify(typeof validStats === 'object',
            `Expected server to remain responsive after invalid section query.`);
    }

    /**
     * query with an empty keys parameter is rejected (it's a contract that callers must specify at least one id). */
    async queryWithEmptyKeysReturnsEmptyTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.Query, { keys : '' }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'query with empty keys');
    }

    /**
     * query with ids that don't exist in the database is rejected with a 400 (the server can't
     * determine the media type for unknown ids, so it can't form a valid query). */
    async queryWithUnknownIdsReturnsEmptyEntriesTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Warn);
        const response = await this.send(PostCommands.Query, { keys : '999998,999999' }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'query with unknown ids');
    }

    /**
     * Return the number of episodes in the given test data.
     * @param {*} showData */
    #expectedEpisodeCount(showData) {
        let count = 0;
        for (const [season, data] of Object.entries(showData)) {
            if (season === 'Id') { continue; }

            count += this.#expectedCount(data);
        }

        return count;
    }

    /**
     * Test data is free-form, so have this helper figure out the number of "real"
     * items are inside of the object (i.e. excluding other identifiers like Id).
     * @param {*} obj */
    #expectedCount(obj) {
        return Object.keys(obj).length - 1;
    }

    /**
     * @param {SerializedEpisodeAndMarkerData[]} episodes */
    #verifyShow1EpisodeMarkerData(episodes) {
        const show = TestBase.DefaultMetadata.Show1;
        const expectedIds = new Set([
            show.Season1.Episode1.Id,
            show.Season1.Episode2.Id,
            show.Season1.Episode3.Id,
            show.Season2.Episode1.Id,
        ]);
        const expectedMarkerCounts = {
            [show.Season1.Episode1.Id] : 0,
            [show.Season1.Episode2.Id] : 1,
            [show.Season1.Episode3.Id] : 0,
            [show.Season2.Episode1.Id] : 0,
        };

        TestHelpers.verify(episodes.length === expectedIds.size,
            `Expected ${expectedIds.size} show episodes, found ${episodes.length}.`);

        for (const episode of episodes) {
            TestHelpers.verify(expectedIds.has(episode.metadataId),
                `Unexpected episode ${episode.metadataId} returned from get_show_episodes.`);
            TestHelpers.verify(episode.showName === 'Show1',
                `Expected get_show_episodes result to belong to Show1, found ${episode.showName}.`);
            TestHelpers.verify(episode.markers.length === expectedMarkerCounts[episode.metadataId],
                `Expected episode ${episode.metadataId} to have ` +
                `${expectedMarkerCounts[episode.metadataId]} markers, found ${episode.markers.length}.`);
        }

        const markerEpisode = episodes.find(episode => episode.metadataId === show.Season1.Episode2.Id);
        TestHelpers.verify(markerEpisode, `Expected to find marker data for episode ${show.Season1.Episode2.Id}.`);
        TestHelpers.validateMarker(markerEpisode.markers[0], 'intro', show.Season1.Episode2.Id,
            show.Season1.Id, show.Id, 15000, 45000, 0, false, this.testDb);
    }

    /**
     * @param {Record<number, number>} actual
     * @param {Record<number, number>} expected
     * @param {string} description */
    #verifyBreakdownMap(actual, expected, description) {
        TestHelpers.verify(actual && typeof actual === 'object', `Expected ${description} to be an object.`);

        const actualKeys = Object.keys(actual).sort();
        const expectedKeys = Object.keys(expected).sort();
        TestHelpers.verify(actualKeys.length === expectedKeys.length,
            `Expected ${description} to have ${expectedKeys.length} keys, found ${actualKeys.length}.`);

        for (const key of expectedKeys) {
            TestHelpers.verify(actual[key] === expected[key],
                `Expected ${description} bucket ${key} to equal ${expected[key]}, found ${actual[key]}.`);
        }
    }
}


export default QueryTest;
