import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';

import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';
import { TestLog } from '../TestRunner.js';

import { PostCommands } from '../../Shared/PostCommands.js';
import { ProjectRoot } from '../../Server/Config/MarkerEditorConfig.js';
import { testFfmpeg } from '../../Server/RuntimeChecks.js';
import { Thumbnails } from '../../Server/ThumbnailManager.js';

/**
 * Tests for preview thumbnails. FFmpeg-based thumbnails are generated from small test videos, so those
 * tests are skipped if ffmpeg isn't available. BIF-based thumbnails use hand-crafted index files. */
export default class ThumbnailTest extends TestBase {
    /** Whether ffmpeg is available to generate test videos and thumbnails. */
    #hasFfmpeg = testFfmpeg();

    /** Temporary directory holding test media.
     * @type {string} */
    #dir;

    /** Hash of the BIF file used by missingBifHashDoesNotBreakEpisodes. */
    static #episodeHash = '13579bdf02468ace';

    /** The movie used for most tests. Its only media_item is 12. */
    static #movieId = TestBase.DefaultMetadata.Movie1.Id;
    static #mediaItemId = 12;

    constructor() {
        super();
        this.testMethods = [
            this.unknownDurationThumbnailsDiffer,
            this.shortDurationThumbnailsDiffer,
            this.fileCacheNotReusedAfterResume,
            this.missingFileFoundAfterNegativeResultExpires,
            this.renamedFileFoundAgain,
            this.generationDoesNotBlockServer,
            this.emptyCachedFileIsRegenerated,
            this.noTempFilesLeftBehind,
            this.regeneratedBifFoundAgain,
            this.missingBifHashDoesNotBreakEpisodes,
            this.missingFileDoesNotBreakThumbnailCheck,
        ];
    }

    className() { return 'ThumbnailTest'; }

    setupConfig() {
        this.createConfig({ features : { previewThumbnails : this.#hasFfmpeg, preciseThumbnails : this.#hasFfmpeg } });
    }

    /**
     * Create test media before the server starts, and remove it once all tests are done.
     * @param {string[]?} methods */
    async runTests(methods) {
        this.#dir = mkdtempSync(join(tmpdir(), 'markerEditorThumbs-'));
        try {
            if (this.#hasFfmpeg) {
                // 4 second videos that are red, blue, or red for 2 seconds then blue for 2 seconds.
                this.#makeVideo('red.mp4', 'red', 'red');
                this.#makeVideo('blue.mp4', 'blue', 'blue');
                this.#makeVideo('redBlue.mp4', 'red', 'blue');
            }

            return await super.runTests(methods);
        } finally {
            rmSync(this.#dir, { recursive : true, force : true });
        }
    }

    testMethodTeardown() {
        this.testDb.exec(`
            DELETE FROM media_parts WHERE media_item_id IN (12, 13, 14) OR hash='${ThumbnailTest.#episodeHash}';
            UPDATE media_parts SET hash=NULL;
            UPDATE media_items SET duration=600000 WHERE id IN (12, 13, 14);`);

        // Some tests use a different config. The server rereads it when resuming for the next test.
        this.setupConfig();
    }

    /**
     * Thumbnails for an item whose duration is NULL in the database should still be
     * generated for the requested timestamp, not clamped to a negative timestamp. */
    async unknownDurationThumbnailsDiffer() {
        if (this.#skip()) {
            return;
        }

        await this.#verifyDistinctThumbnails(null);
    }

    /**
     * Same as above, but with a (wrong) duration less than a second. */
    async shortDurationThumbnailsDiffer() {
        if (this.#skip()) {
            return;
        }

        await this.#verifyDistinctThumbnails(500);
    }

    /**
     * After a suspend/resume, cached thumbnail files from before the suspend shouldn't be used, since
     * the file (or the entire database) might have changed in the meantime. */
    async fileCacheNotReusedAfterResume() {
        if (this.#skip()) {
            return;
        }

        this.#setFile(join(this.#dir, 'red.mp4'), 4000);
        const before = await this.#getThumbnail(1000);

        this.testDb.run('UPDATE media_parts SET file=? WHERE media_item_id=?;', [join(this.#dir, 'blue.mp4'), ThumbnailTest.#mediaItemId]);
        await this.suspend();
        await this.resume();

        const after = await this.#getThumbnail(1000);
        TestHelpers.verify(!before.equals(after), `Expected a new thumbnail after the file changed across a resume, got the old one.`);
    }

    /**
     * Items that don't have thumbnails should be checked again after a while, as the
     * file might have been temporarily unavailable (e.g. a sleeping NAS). */
    async missingFileFoundAfterNegativeResultExpires() {
        if (this.#skip()) {
            return;
        }

        const file = join(this.#dir, 'notThereYet.mp4');
        this.#setFile(file, 4000);
        await this.#verifyHasThumbs(false);

        copyFileSync(join(this.#dir, 'red.mp4'), file);

        // Don't hit the database (or the file system) on every request for items without thumbnails.
        await this.#verifyHasThumbs(false);

        const now = Date.now;
        try {
            const start = now();
            Date.now = () => start + 60000;
            TestHelpers.verify(Thumbnails.hasThumbnails(ThumbnailTest.#movieId) === true,
                `Expected hasThumbnails to be true once the file exists and the negative result expired.`);
        } finally {
            Date.now = now;
        }

        await this.#getThumbnail(1000);
    }

    /**
     * If a file is renamed after we've found it, thumbnail retrieval should look for it again instead of failing forever. */
    async renamedFileFoundAgain() {
        if (this.#skip()) {
            return;
        }

        const oldFile = join(this.#dir, 'beforeRename.mp4');
        const newFile = join(this.#dir, 'afterRename.mp4');
        copyFileSync(join(this.#dir, 'red.mp4'), oldFile);
        this.#setFile(oldFile, 4000);
        await this.#getThumbnail(500);

        renameSync(oldFile, newFile);
        this.testDb.run('UPDATE media_parts SET file=? WHERE media_item_id=?;', [newFile, ThumbnailTest.#mediaItemId]);
        await this.#getThumbnail(1500);
    }

    /**
     * Generating a thumbnail shouldn't block the server, and concurrent requests for
     * the same thumbnail should share the same ffmpeg invocation. */
    async generationDoesNotBlockServer() {
        if (this.#skip()) {
            return;
        }

        this.#setFile(join(this.#dir, 'red.mp4'), 4000);
        const order = [];
        const first = Thumbnails.getThumbnail(ThumbnailTest.#movieId, 2500);
        const second = Thumbnails.getThumbnail(ThumbnailTest.#movieId, 2500);
        setImmediate(() => order.push('immediate'));
        const [a, b] = await Promise.all([first, second]);
        order.push('thumbnail');

        TestHelpers.verify(order[0] === 'immediate', `Expected the event loop to keep running while generating a thumbnail.`);
        TestHelpers.verify(a === b, `Expected concurrent requests for the same thumbnail to share the result.`);
    }

    /**
     * An empty thumbnail file left behind by a failed ffmpeg run shouldn't be served from the file cache. */
    async emptyCachedFileIsRegenerated() {
        if (this.#skip()) {
            return;
        }

        this.#setFile(join(this.#dir, 'red.mp4'), 4000);
        const cacheDir = join(ProjectRoot(), 'cache', `${ThumbnailTest.#movieId}`);
        mkdirSync(cacheDir, { recursive : true });
        writeFileSync(join(cacheDir, '1700.jpg'), '');

        const thumb = await this.#getThumbnail(1700);
        TestHelpers.verify(thumb.length > 0, `Expected an empty cached thumbnail file to be regenerated.`);
    }

    /**
     * ffmpeg writes to a temporary file that's renamed once it succeeds, so a partial file is never served.
     * Neither successful nor failed runs should leave temporary files behind. */
    async noTempFilesLeftBehind() {
        if (this.#skip()) {
            return;
        }

        // Unknown duration, so requests past the end of the video aren't clamped, and fail.
        this.#setFile(join(this.#dir, 'red.mp4'), null);
        await this.#getThumbnail(1200);
        const failed = await this.get(`t/${ThumbnailTest.#movieId}/30000`);
        TestHelpers.verify(failed.status !== 200, `Expected a thumbnail past the end of the video to fail, found ${failed.status}.`);

        const files = readdirSync(join(ProjectRoot(), 'cache', `${ThumbnailTest.#movieId}`));
        TestHelpers.verify(files.length === 1 && files[0] === '1200.jpg',
            `Expected only the generated thumbnail in the cache folder, found ${JSON.stringify(files)}.`);
    }

    /**
     * If Plex regenerates an item's BIF file, we should find the new one instead of failing forever. */
    async regeneratedBifFoundAgain() {
        const dataPath = join(this.#dir, 'PlexData');
        mkdirSync(join(dataPath, 'Media', 'localhost'), { recursive : true });
        await this.suspend();
        this.createConfig({ dataPath : dataPath, features : { previewThumbnails : true, preciseThumbnails : false } });
        await this.resume();

        const oldHash = '0123456789abcdef';
        const newHash = 'fedcba9876543210';
        const oldBif = this.#makeBif(dataPath, oldHash, 'OLD');
        this.testDb.run('INSERT INTO media_parts (media_item_id, hash) VALUES (?, ?);', [ThumbnailTest.#mediaItemId, oldHash]);
        let thumb = await this.#getThumbnail(0);
        TestHelpers.verify(thumb.toString() === 'OLD0', `Expected the thumbnail from the original BIF file, found "${thumb}".`);

        rmSync(oldBif);
        this.#makeBif(dataPath, newHash, 'NEW');
        this.testDb.run('UPDATE media_parts SET hash=? WHERE media_item_id=?;', [newHash, ThumbnailTest.#mediaItemId]);
        thumb = await this.#getThumbnail(2000);
        TestHelpers.verify(thumb.toString() === 'NEW1', `Expected the thumbnail from the regenerated BIF file, found "${thumb}".`);
    }

    /**
     * A media part without a hash (e.g. one Plex hasn't analyzed yet) shouldn't prevent us from checking the item's
     * other parts, and shouldn't make the entire season's episode list fail to load. */
    async missingBifHashDoesNotBreakEpisodes() {
        const dataPath = join(this.#dir, 'PlexData');
        mkdirSync(join(dataPath, 'Media', 'localhost'), { recursive : true });
        await this.suspend();
        this.createConfig({ dataPath : dataPath, features : { previewThumbnails : true, preciseThumbnails : false } });
        await this.resume();

        // Show1 S01E01 has media_items 1 and 2, and S01E02 has 3 and 4. Existing parts have NULL hashes.
        const season = TestBase.DefaultMetadata.Show1.Season1;
        this.#makeBif(dataPath, ThumbnailTest.#episodeHash, 'EP');
        this.testDb.run('INSERT INTO media_parts (media_item_id, hash) VALUES (2, ?);', [ThumbnailTest.#episodeHash]);
        this.testDb.run(`UPDATE media_parts SET hash='' WHERE media_item_id=3;`);

        const episodes = await this.send(PostCommands.GetEpisodes, { id : season.Id });
        TestHelpers.verify(episodes instanceof Array && episodes.length === 3,
            `Expected get_episodes to return 3 episodes, found ${JSON.stringify(episodes)}.`);
        const expected = { [season.Episode1.Id] : true, [season.Episode2.Id] : false, [season.Episode3.Id] : false };
        for (const episode of episodes) {
            TestHelpers.verify(episode.hasThumbnails === expected[episode.metadataId],
                `Expected hasThumbnails=${expected[episode.metadataId]} for ${episode.metadataId}, found ${episode.hasThumbnails}.`);
        }
    }

    /**
     * A media part without a file path shouldn't prevent us from checking the item's other parts. */
    async missingFileDoesNotBreakThumbnailCheck() {
        if (this.#skip()) {
            return;
        }

        await this.suspend();
        this.createConfig({
            features : { previewThumbnails : true, preciseThumbnails : true },
            pathMappings : [{ from : '/notARealPath', to : join(this.#dir, 'notARealPath') }] });
        await this.resume();

        this.testDb.run('INSERT INTO media_parts (media_item_id, file, size) VALUES (?, NULL, 2000);', [ThumbnailTest.#mediaItemId]);
        this.#setFile(join(this.#dir, 'red.mp4'), 4000);
        await this.#verifyHasThumbs(true);
    }

    /**
     * Point the test movie at the given file, with the given duration.
     * @param {string} file
     * @param {number?} duration */
    #setFile(file, duration) {
        this.testDb.run('INSERT INTO media_parts (media_item_id, file, size) VALUES (?, ?, 1000);', [ThumbnailTest.#mediaItemId, file]);
        this.testDb.run('UPDATE media_items SET duration=? WHERE id=?;', [duration, ThumbnailTest.#mediaItemId]);
    }

    /**
     * Verify that thumbnails from the red and blue halves of a video are different when the item has the given duration.
     * @param {number?} duration */
    async #verifyDistinctThumbnails(duration) {
        this.#setFile(join(this.#dir, 'redBlue.mp4'), duration);
        const red = await this.#getThumbnail(500);
        const blue = await this.#getThumbnail(3000);
        TestHelpers.verify(!red.equals(blue), `Expected different thumbnails at 500ms and 3000ms with duration=${duration}.`);
    }

    /**
     * Retrieve the thumbnail for the test movie at the given timestamp, verifying the request succeeded.
     * @param {number} timestamp
     * @returns {Promise<Buffer>} */
    async #getThumbnail(timestamp) {
        const result = await this.get(`t/${ThumbnailTest.#movieId}/${timestamp}`);
        TestHelpers.verify(result.status === 200, `Expected thumbnail request at ${timestamp} to return 200, found ${result.status}.`);
        return Buffer.from(await result.arrayBuffer());
    }

    /**
     * Verify that check_thumbs returns the expected value for the test movie.
     * @param {boolean} expected */
    async #verifyHasThumbs(expected) {
        const result = await this.send('check_thumbs', { id : ThumbnailTest.#movieId });
        TestHelpers.verify(result.hasThumbnails === expected, `Expected hasThumbnails=${expected}, found ${result.hasThumbnails}.`);
    }

    /**
     * Create a 4 second video whose first and last two seconds are the given colors.
     * @param {string} name
     * @param {string} first
     * @param {string} second */
    #makeVideo(name, first, second) {
        execFileSync('ffmpeg', [
            '-loglevel', 'error',
            '-f', 'lavfi', '-i', `color=c=${first}:s=64x48:d=2:r=5`,
            '-f', 'lavfi', '-i', `color=c=${second}:s=64x48:d=2:r=5`,
            '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
            '-c:v', 'mpeg4', '-g', '1',
            '-y', join(this.#dir, name)]);
    }

    /**
     * Create a minimal BIF file with two thumbnails two seconds apart, whose contents are `${prefix}0` and `${prefix}1`.
     * @param {string} dataPath
     * @param {string} hash
     * @param {string} prefix
     * @returns {string} The path to the new BIF file. */
    #makeBif(dataPath, hash, prefix) {
        const dir = join(dataPath, 'Media', 'localhost', hash[0], hash.substring(1) + '.bundle', 'Contents', 'Indexes');
        mkdirSync(dir, { recursive : true });
        const header = Buffer.alloc(0x50);
        header.writeInt32LE(2, 0xC);
        const thumbs = [Buffer.from(`${prefix}0`), Buffer.from(`${prefix}1`)];
        header.writeInt32LE(0, 0x40);
        header.writeInt32LE(header.length, 0x44);
        header.writeInt32LE(2, 0x48);
        header.writeInt32LE(header.length + thumbs[0].length, 0x4C);
        const bifPath = join(dir, 'index-sd.bif');
        writeFileSync(bifPath, Buffer.concat([header, ...thumbs]));
        return bifPath;
    }

    /** Returns whether the current test should be skipped because ffmpeg isn't available. */
    #skip() {
        if (!this.#hasFfmpeg) {
            TestLog.warn(`ffmpeg not found, skipping FFmpeg thumbnail test.`);
        }

        return !this.#hasFfmpeg;
    }
}
