import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import { PostCommands } from '../../Shared/PostCommands.js';

/** @typedef {!import('../../Shared/PlexTypes.js').ChapterData} ChapterData */
/** @typedef {!import('../../Shared/PlexTypes.js').ChapterMap} ChapterMap */

/**
 * Verifies the behavior of querying for chapter data for media items.
 */
class ChapterTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.testNoChapters,
            this.testNamedChapters,
            this.testUnnamedChapters,
            this.testMultipleParts,
            this.testSeasonChapters,
            this.testShowChapters,
            this.testCorruptedExtraDataDoesNotCrashTest,
            this.testItemWithNoMediaPartsRowTest,
        ];
    }

    className() { return 'ChapterTest'; }

    async testNoChapters() {
        // Show2, S01E01 has no chapters (see setupPlexDbTestTables)
        const id = TestBase.DefaultMetadata.Show2.Season1.Episode1.Id;
        /** @type {ChapterMap} */
        const data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [id]);
        TestHelpers.verify(data[id].length === 0, `Expected an empty chapter array, found ${data[id].length}.`);
    }

    async testNamedChapters() {
        const id = TestBase.DefaultMetadata.Show1.Season2.Episode1.Id;
        /** @type {ChapterMap} */
        const data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [id]);

        // Based on setupPlexDbTestTables's testChapters
        const chapters = data[id];
        this.#verifyChapters(chapters, 7, 'PART');
    }

    async testUnnamedChapters() {
        const id = TestBase.DefaultMetadata.Show1.Season1.Episode3.Id;
        /** @type {ChapterMap} */
        const data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [id]);
        this.#verifyChapters(data[id], 6);
    }

    async testMultipleParts() {
        // Test two scenarios - one where the first part is empty and the second has chapters,
        // and where the first part has chapters and the second doesn't. Ensure in both cases that
        // we pick up the item with chapters.
        let id = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        /** @type {ChapterMap} */
        let data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [id]);
        this.#verifyChapters(data[id], 4, 'ch');

        id = TestBase.DefaultMetadata.Show1.Season1.Episode2.Id;
        data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [id]);
        this.#verifyChapters(data[id], 5, 'part');
    }

    async testSeasonChapters() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        const id = season.Id;
        /** @type {ChapterMap} */
        const data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [season.Episode1.Id, season.Episode2.Id, season.Episode3.Id]);
        this.#verifyChapters(data[season.Episode1.Id], 4, 'ch');
        this.#verifyChapters(data[season.Episode2.Id], 5, 'part');
        this.#verifyChapters(data[season.Episode3.Id], 6);
    }

    async testShowChapters() {
        const show = TestBase.DefaultMetadata.Show1;
        const id = show.Id;
        /** @type {ChapterMap} */
        const data = await this.send(PostCommands.GetChapters, { id });
        this.#verifyResultKeys(data, [
            show.Season1.Episode1.Id,
            show.Season1.Episode2.Id,
            show.Season1.Episode3.Id,
            show.Season2.Episode1.Id]
        );

        this.#verifyChapters(data[show.Season1.Episode1.Id], 4, 'ch');
        this.#verifyChapters(data[show.Season1.Episode2.Id], 5, 'part');
        this.#verifyChapters(data[show.Season1.Episode3.Id], 6);
        this.#verifyChapters(data[show.Season2.Episode1.Id], 7, 'PART');
    }

    /**
     * Malformed extra_data should produce a clean ServerError (HTTP 500), not an uncaught crash.
     * Verifies the error path is wrapped, not a server kill. */
    async testCorruptedExtraDataDoesNotCrashTest() {
        const id = TestBase.DefaultMetadata.Show1.Season1.Episode2.Id;

        // Overwrite extra_data with malformed content for this episode's media_parts row.
        this.testDb.run(`
            UPDATE media_parts SET extra_data='pv%3Achapters=NotValidUriEncodedJson{{{'
            WHERE media_item_id IN (SELECT id FROM media_items WHERE metadata_item_id=?);`, [id]);

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.GetChapters, { id }, true /*raw*/);
        await TestHelpers.verifyError(response, 500, 'corrupted chapter data');

        // Subsequent valid request should still work - the corrupted item didn't kill the server.
        const okId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const data = await this.send(PostCommands.GetChapters, { id : okId });
        TestHelpers.verify(data[okId] instanceof Array,
            `Expected server to remain functional after corrupted-data request, found ${typeof data?.[okId]}.`);
    }

    /**
     * An item with no associated media_parts row should return cleanly - either an empty array or
     * an absent key. The server must NOT crash or return a malformed response. */
    async testItemWithNoMediaPartsRowTest() {
        // Show3.Season1.Episode2 (id=14) has a media_item row but no media_parts row in the seeded test data.
        const id = TestBase.DefaultMetadata.Show3.Season1.Episode2.Id;

        /** @type {ChapterMap} */
        const data = await this.send(PostCommands.GetChapters, { id });
        TestHelpers.verify(!!data, `Expected get_chapters to return a response for an item with no media_parts.`);
        // Two acceptable contracts: key absent, OR key present with an empty array.
        const value = data[id];
        const acceptable = value === undefined || (value instanceof Array && value.length === 0);
        TestHelpers.verify(acceptable,
            `Expected data[${id}] to be empty or absent, found ${JSON.stringify(value)}.`);
    }

    /**
     * Verify that the ChapterMap returned has data for the given ids, and only the given ids.
     * @param {ChapterMap} data
     * @param {number[]} ids */
    #verifyResultKeys(data, ids) {
        TestHelpers.verify(data, `Unexpected response from chapter query.`);
        const keyLen = Object.keys(data).length;
        TestHelpers.verify(keyLen === ids.length,
            `Expected chapter query to return data for ${ids.length} items, found ${keyLen}`);
        for (const id of ids) {
            TestHelpers.verify(data[id], `Expected chapter query to return data for ${id}, but it wasn't found.`);
        }
    }

    /**
     * Verify chapter data is the expected length and has the expected fields.
     * @param {ChapterData[]} chapters
     * @param {number} count Expected chapter count
     * @param {string} prefix Expected chapter name prefix */
    #verifyChapters(chapters, count, prefix) {
        TestHelpers.verify(chapters.length === count, `Expected chapters to have ${count} items, found ${chapters.length}.`);
        for (const chapter of chapters) {
            const keyLen = Object.keys(chapter).length;
            TestHelpers.verify(keyLen === 4, `Each chapter should have 4 values, found ${keyLen}`);
            TestHelpers.verify(chapter.name !== undefined, `Each chapter should have a name (even if empty), but none was found`);
            if (prefix) {
                TestHelpers.verify(chapter.name.startsWith(prefix), `Unexpected chapter name`);
            } else {
                TestHelpers.verify(chapter.name.length === 0, `Expected unnamed chapter, found a name`);
            }

            TestHelpers.verify(chapter.start !== undefined, `Each chapter should have a start timestamp, but none was found.`);
            TestHelpers.verify(chapter.end !== undefined, `Each chapter should have an end timestamp, but none was found.`);
            TestHelpers.verify(typeof chapter.index === 'number' && chapter.index >= 0,
                `Each chapter should have a positive index, but found '${chapter.index}'`);
        }
    }
}

export default ChapterTest;
