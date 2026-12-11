import FormData from 'form-data';
import { gunzipSync } from 'zlib';

import { BulkMarkerResolveType } from '../../Shared/PlexTypes.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

/** @typedef {!import('../../Shared/PlexTypes').SerializedBulkAddResult} SerializedBulkAddResult */
/** @typedef {!import('../../Shared/PlexTypes').SerializedMarkerData} SerializedMarkerData */
/** @typedef {!import('../../Shared/PlexTypes').SerializedEpisodeData} SerializedEpisodeData */

/**
 * Test the behavior of bulk adding markers.
 */
class BulkAddTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.easyBulkAddEpisodeTest,
            this.easyBulkAddSeasonTest,
            this.easyBulkAddShowTest,
            this.bulkAddNegativeOffsetTest,
            this.bulkAddBothNegativeOffsetTest,
            this.bulkAddInvalidNegativeOffsetTest,
            this.bulkAddUnknownResolveTypeTest,
            this.bulkAddTooNegativeOffsetTest,
            this.bulkAddNegativeZeroTest,
            this.bulkAddOverlapResolveTypeFailFailsTest,
            this.bulkAddOverlapResolveTypeFailWithIgnoreSucceedsTest,
            this.bulkAddOverlapResolveTypeMergeSucceedsTest,
            this.bulkAddOverlapResolveTypeOverwriteSucceedsTest,
            this.bulkAddOverlapSwallows1Test,
            this.bulkAddOverlapSwallows2Test,
            this.bulkAddOverlapOverwriteDeletesMultipleTest,
            this.bulkAddOverlapResolveTypeIgnoreSucceedsTest,
            this.bulkAddTruncatedTest,
            this.bulkAddStartsJustBeforeEndOfEpisodeTest,
            this.bulkAddSkipsEpisodesThatEndBeforeMarkerTest,
            this.bulkAddSkipsOnlyEpisodeTest,
            this.bulkAddCustomTest,
            this.bulkAddCustomImplicitIgnoreTest,
            this.bulkAddOnMovieRejectedTest,
            this.bulkAddWithStartEqualsEndRejectedTest,
            this.bulkAddWithStartGreaterThanEndRejectedTest,
            this.bulkAddCustomWithInvalidEntryRejectedTest,
            this.bulkAddCustomNonNumericTimestampRejectedTest,
            this.bulkAddCustomTimestampsConvertedToIntegersTest,
            this.bulkAddInvalidMarkerTypeRejectedTest,
            this.bulkAddIdenticalMarkerTimingsReportedAsConflictTest,
            this.bulkAddAllEpisodesIgnoredAppliesZeroMarkersTest,
        ];
    }

    className() { return 'BulkAddTest'; }

    /**
     * Test the easiest scenario - bulk add a marker that has no conflicts with existing markers. */
    easyBulkAddEpisodeTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            0,
            10000,
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            [   { id : TestBase.NextMarkerIndex, start : 0, end : 10000, index : 0 },
                { id : episode.Marker1.Id, start : episode.Marker1.Start, end : episode.Marker1.End, index : 1 }
            ],
            {}
        );
    }

    /**
     * Basic scenario - add a marker to a season that has no conflicts. */
    easyBulkAddSeasonTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : 0, end : 10000, index : 0 },
            { id : TestBase.NextMarkerIndex + 1, start : 0, end : 10000, index : 0 },
            this.#testMarkerFromTestData(season.Episode1.Marker1, 1),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 1),
            this.#testMarkerFromTestData(season.Episode2.Marker2, 2),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 3),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            0,
            10000,
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            expectedMarkers,
            {}
        );
    }

    /**
     * Basic scenario - add a marker to a show that has no conflicts. */
    easyBulkAddShowTest() {
        const show = TestBase.DefaultMetadata.Show3;
        const newStart = 50000;
        const newEnd = 70000;
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : newStart, end : newEnd, index : 1 },
            { id : TestBase.NextMarkerIndex + 1, start : newStart, end : newEnd, index : 1 },
            { id : TestBase.NextMarkerIndex + 2, start : newStart, end : newEnd, index : 1 },
            this.#testMarkerFromTestData(show.Season1.Episode1.Marker1, 0),
            this.#testMarkerFromTestData(show.Season1.Episode2.Marker1, 0),
            this.#testMarkerFromTestData(show.Season1.Episode2.Marker2, 2),
            this.#testMarkerFromTestData(show.Season1.Episode2.Marker3, 3),
            this.#testMarkerFromTestData(show.Season2.Episode1.Marker1, 0),
        ];
        return this.#verifyBulkAdd(
            show.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            expectedMarkers,
            {}
        );
    }

    /**
     * Treat negative indexes as offset from end. */
    bulkAddNegativeOffsetTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            520000, // 8:40.00
            -30000, // 10:00.00 - 30.00 = 9:30.00
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            [   { id : TestBase.NextMarkerIndex, start : 520000, end : 570000, index : 1 },
                { id : episode.Marker1.Id, start : episode.Marker1.Start, end : episode.Marker1.End, index : 0 }
            ],
            {}
        );
    }

    /**
     * Test when both offsets are negative. */
    bulkAddBothNegativeOffsetTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            -60000,
            -30000,
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            [   { id : TestBase.NextMarkerIndex, start : 540000, end : 570000, index : 1 },
                { id : episode.Marker1.Id, start : episode.Marker1.Start, end : episode.Marker1.End, index : 0 }
            ],
            {}
        );
    }

    /**
     * An unknown resolve type is a problem with the request, not the server. */
    async bulkAddUnknownResolveTypeTest() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.BulkAdd, {
            id : TestBase.DefaultMetadata.Show3.Season1.Id,
            start : 1000,
            end : 5000,
            type : 'intro',
            resolveType : BulkMarkerResolveType.Max + 1,
            ignored : '',
        }, true /*raw*/);

        await TestHelpers.verifyBadRequest(response, 'bulk_add with an unknown resolve type');
    }

    /**
     * Ensure a combination of positive+negative offsets don't apply if the start is later than the end. */
    bulkAddInvalidNegativeOffsetTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            580000, // 9:40.00
            -30000, // 10:00.00 - 30.00 = 9:30.00
            BulkMarkerResolveType.Fail,
            [],
            false,
            true,
            [ { id : episode.Marker1.Id, start : episode.Marker1.Start, end : episode.Marker1.End, index : 0 } ],
            {}
        );
    }

    /** Ensure we fail with a negative timestamp that is longer than the episode, even if our resolve type isn't 'Fail'. */
    bulkAddTooNegativeOffsetTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            -610000,
            -30000,
            BulkMarkerResolveType.Merge,
            [],
            false,
            true,
            [ { id : episode.Marker1.Id, start : episode.Marker1.Start, end : episode.Marker1.End, index : 0 } ],
            {}
        );
    }

    bulkAddNegativeZeroTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            570000,
            '-0',
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            [   { id : TestBase.NextMarkerIndex, start : 570000, end : 600000, index : 1 },
                { id : episode.Marker1.Id, start : episode.Marker1.Start, end : episode.Marker1.End, index : 0 }
            ],
            {}
        );
    }

    /**
     * Ensure nothing is applied when a bulk add overlaps with an existing marker and
     * the resolve type is Fail */
    bulkAddOverlapResolveTypeFailFailsTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const expectedMarkers = [
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker2, 1),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 2),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            30000,
            50000,
            BulkMarkerResolveType.Fail,
            [],
            false,
            true,
            expectedMarkers,
            {}
        );
    }

    /**
     * Ensure we apply a bulk add when the only episode with a conflict is explicitly ignored
     * when the resolve type is Fail. */
    bulkAddOverlapResolveTypeFailWithIgnoreSucceedsTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 300000;
        const newEnd = 350000;
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : newStart, end : newEnd, index : 1 },
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker2, 1),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 2),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Fail,
            [season.Episode2.Id],
            false,
            false,
            expectedMarkers,
            {}
        );
    }

    /**
     * Ensure existing markers are expanded when bulk add markers overlap with existing
     * markers and the resolve type is Merge. */
    bulkAddOverlapResolveTypeMergeSucceedsTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 330000;
        const newEnd = 350000;
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : newStart, end : newEnd, index : 1 },
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker2, 1, 300000, newEnd),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 2),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Merge,
            [],
            true,
            false,
            expectedMarkers,
            {}
        );
    }

    /**
     * Ensure existing markers are deleted when bulk add markers overlap with existing
     * markers and the resolve type is Overwrite. */
    bulkAddOverlapResolveTypeOverwriteSucceedsTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 330000;
        const newEnd = 350000;

        // Two new markers (S01E01/S01E02), and delete the existing S01E02 marker that overlaps.
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : newStart, end : newEnd, index : 1 },
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
            { id : TestBase.NextMarkerIndex + 1, start : newStart, end : newEnd, index : 1 },
            this.#testMarkerFromTestData(season.Episode2.Marker3, 2),
        ];

        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Overwrite,
            [],
            true,
            false,
            expectedMarkers,
            { [season.Episode2.Id] : [{ id : season.Episode2.Marker2.Id, deleted : true }] }
        );
    }

    /**
     * Ensure a bulk add that swallows two markers expands the first and deletes the second
     * when the resolve type is Merge. Bulk add start after first marker's start. */
    bulkAddOverlapSwallows1Test() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 16000;
        const newEnd = 350000;
        const expectedMarkers = [
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0, 15000, newEnd),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0, 15000, newEnd),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 1),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Merge,
            [],
            true,
            false,
            expectedMarkers,
            { [season.Episode2.Id] : [{ id : season.Episode2.Marker2.Id, deleted : true }] }
        );
    }

    /**
     * Ensure a bulk add that swallows two markers expands the first and deletes the second
     * when the resolve type is Merge. Bulk add start before first marker's start. */
    bulkAddOverlapSwallows2Test() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 0;
        const newEnd = 350000;
        const expectedMarkers = [
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0, newStart, newEnd),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0, newStart, newEnd),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 1),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Merge,
            [],
            true,
            false,
            expectedMarkers,
            { [season.Episode2.Id] : [{ id : season.Episode2.Marker2.Id, deleted : true }] }
        );
    }

    /**
     * Ensure a bulk add that swallows two markers deletes both when the resolve type is Overwrite. */
    bulkAddOverlapOverwriteDeletesMultipleTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 16000;
        const newEnd = 350000;

        // Two new markers, three deleted.
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : newStart, end : newEnd, index : 0 },
            this.#testMarkerFromTestData(season.Episode2.Marker3, 1),
            { id : TestBase.NextMarkerIndex + 1, start : newStart, end : newEnd, index : 0 },
        ];
        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Overwrite,
            [],
            true,
            false,
            expectedMarkers,
            {
                [season.Episode1.Id] : [{ id : season.Episode1.Marker1.Id, deleted : true }],
                [season.Episode2.Id] : [
                    { id : season.Episode2.Marker1.Id, deleted : true },
                    { id : season.Episode2.Marker2.Id, deleted : true },
                ]
            }
        );
    }

    /**
     * Ensure episodes are ignored when existing markers conflict with the bulk
     * add when the resolve type is Ignore. */
    bulkAddOverlapResolveTypeIgnoreSucceedsTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const newStart = 330000;
        const newEnd = 350000;
        const expectedMarkers = [
            { id : TestBase.NextMarkerIndex, start : newStart, end : newEnd, index : 1 },
            this.#testMarkerFromTestData(season.Episode1.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
            this.#testMarkerFromTestData(season.Episode2.Marker2, 1),
            this.#testMarkerFromTestData(season.Episode2.Marker3, 2),
        ];
        return this.#verifyBulkAdd(
            season.Id,
            newStart,
            newEnd,
            BulkMarkerResolveType.Ignore,
            [],
            true,
            false,
            expectedMarkers,
            {}
        );
    }

    /**
     * Ensure we limit the marker end to the end of the episode if
     * the specified end is over the duration of an episode. */
    bulkAddTruncatedTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            50000,
            9999999, // Any value greater than the 10 minute length of 600000
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            [   { id : TestBase.NextMarkerIndex, start : 50000, end : 600000, index : 1 },
                this.#testMarkerFromTestData(episode.Marker1, 0)
            ],
            {}
        );
    }

    /**
     * Ensure a marker that starts before the end of an episode is added, even if only just. */
    bulkAddStartsJustBeforeEndOfEpisodeTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        return this.#verifyBulkAdd(
            episode.Id,
            599999,
            700000,
            BulkMarkerResolveType.Fail,
            [],
            true,
            false,
            [   { id : TestBase.NextMarkerIndex, start : 599999, end : 600000, index : 1 },
                this.#testMarkerFromTestData(episode.Marker1, 0)
            ],
            {}
        );
    }

    /**
     * Ensure episodes that end at or before the start of the new marker are left untouched,
     * without preventing the marker from being added to other episodes. */
    async bulkAddSkipsEpisodesThatEndBeforeMarkerTest() {
        const withMarkers = TestBase.DefaultMetadata.Show3.Season1;
        const withoutMarkers = TestBase.DefaultMetadata.Show1.Season1;
        const { Fail, Merge, Ignore, Overwrite } = BulkMarkerResolveType;

        // The episode with markers has them at [15000-45000], [300000-345000], and [360000-370000]
        const scenarios = [
            { duration : 345000, start : 345000, end : 400000 }, // Starts exactly at the end, overlaps with the last two markers.
            { duration : 345000, start : 350000, end : 400000 }, // Overlaps with a marker that's also beyond the end.
            { duration : 345000, start : 380000, end : 400000 }, // After all existing markers
            { duration : null, start : 0, end : 10000 },         // Unknown duration, before all existing markers.
            { duration : null, start : 310000, end : 320000 },   // Unknown duration, overlaps with an existing marker.
            { duration : 0, start : 310000, end : 320000 },
        ];

        for (const [season, episode] of [[withMarkers, withMarkers.Episode2], [withoutMarkers, withoutMarkers.Episode3]]) {
            for (const { duration, start, end } of scenarios) {
                await this.#withDuration(episode.Id, duration, async () => {
                    for (const resolveType of [Fail, Merge, Ignore, Overwrite]) {
                        for (const custom of [false, true]) {
                            const context = `duration=${duration}, ${start}-${end}, resolveType=${resolveType}, custom=${custom}`;
                            await this.#verifySkipped(season, episode.Id, start, end, resolveType, custom, context);
                        }
                    }
                });
            }
        }
    }

    /**
     * Ensure nothing happens if a marker starts beyond the end of the only episode it applies to. */
    async bulkAddSkipsOnlyEpisodeTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        const result = await this.#verifyBulkAdd(
            episode.Id,
            600000,
            700000,
            BulkMarkerResolveType.Overwrite,
            [],
            true,
            false,
            [ this.#testMarkerFromTestData(episode.Marker1, 0) ],
            {}
        );

        TestHelpers.verify(result.applied && result.ignoredEpisodes.length === 1 && result.ignoredEpisodes[0] === episode.Id,
            `Expected the episode to be reported as ignored, found ${JSON.stringify(result.ignoredEpisodes)}`);
    }

    bulkAddCustomTest() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        return this.#verifyCustomBulkAdd(
            season.Id,
            {
                [season.Episode1.Id] : { start : 0, end : 20000 },
                [season.Episode2.Id] : { start : 1000, end : 12000 },
                [season.Episode3.Id] : { start : 0, end : 15000 },
            },
            BulkMarkerResolveType.Fail,
            true /*expectApply*/,
            false /*expectConflict*/,
            [
                { id : TestBase.NextMarkerIndex,     start : 0, end : 20000, index : 0 },
                { id : TestBase.NextMarkerIndex + 1, start : 1000, end : 12000, index : 0 },
                this.#testMarkerFromTestData(season.Episode2.Marker1, 1),
                { id : TestBase.NextMarkerIndex + 2, start : 0, end : 15000, index : 0 }
            ]
        );
    }

    /**
     * Verify that leaving out data for a given episode results in that episode being ignored. */
    bulkAddCustomImplicitIgnoreTest() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        return this.#verifyCustomBulkAdd(
            season.Id,
            {
                [season.Episode1.Id] : { start : 20000, end : 100000 },
                [season.Episode3.Id] : { start : 0, end : 120000 },
            },
            BulkMarkerResolveType.Fail,
            true /*expectApply*/,
            false /*expectConflict*/,
            [
                { id : TestBase.NextMarkerIndex,     start : 20000, end : 100000, index : 0 },
                this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
                { id : TestBase.NextMarkerIndex + 1, start : 0, end : 120000, index : 0 }
            ]
        );
    }

    /**
     * Bulk add on a movie metadata id should be rejected (movies aren't supported by bulk operations). */
    async bulkAddOnMovieRejectedTest() {
        const movieId = TestBase.DefaultMetadata.Movie1.Id;
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.BulkAdd, {
            id : movieId,
            start : 0,
            end : 10000,
            type : 'intro',
            final : 0,
            resolveType : BulkMarkerResolveType.Fail,
            ignored : '',
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'bulk_add on a movie');
    }

    /**
     * Bulk add with start === end should be rejected (zero-duration markers are invalid). */
    async bulkAddWithStartEqualsEndRejectedTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.BulkAdd, {
            id : episode.Id,
            start : 5000,
            end : 5000,
            type : 'intro',
            final : 0,
            resolveType : BulkMarkerResolveType.Fail,
            ignored : '',
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'bulk_add with start===end');
    }

    /**
     * Bulk add with start > end (both positive) should be rejected. */
    async bulkAddWithStartGreaterThanEndRejectedTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.BulkAdd, {
            id : episode.Id,
            start : 10000,
            end : 5000,
            type : 'intro',
            final : 0,
            resolveType : BulkMarkerResolveType.Fail,
            ignored : '',
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'bulk_add with start>end');
    }

    /**
     * BulkAddCustom with at least one invalid entry (negative start) should reject the whole request. */
    async bulkAddCustomWithInvalidEntryRejectedTest() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        const form = new FormData();
        form.append('id', season.Id);
        form.append('type', 'intro');
        form.append('resolveType', BulkMarkerResolveType.Fail);
        // Mix of valid + invalid (negative start)
        form.append('markers', JSON.stringify({
            [season.Episode1.Id] : { start : 0, end : 5000 },
            [season.Episode3.Id] : { start : -1, end : 5000 }, // invalid
        }));

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await new Promise(resolve => {
            form.submit('http://localhost:3233/add_custom', (err, res) => {
                if (err) throw err;
                resolve(res);
            });
        });
        TestHelpers.verify(response.statusCode === 400,
            `Expected add_custom with mixed valid+invalid entries to return 400, found ${response.statusCode}.`);

        // Verify no marker was added to either episode (whole-batch atomicity).
        const markerMap = await this.send(PostCommands.Query, { keys : [season.Episode1.Id, season.Episode3.Id].join(',') });
        const ep1Markers = (markerMap[season.Episode1.Id] || []).filter(m => m.start === 0 && m.end === 5000);
        TestHelpers.verify(ep1Markers.length === 0,
            `Expected the valid Episode1 entry to be rolled back, found ${ep1Markers.length} matching markers.`);
    }

    /**
     * BulkAddCustom timestamps that aren't fully numeric should be rejected, even if they start with a number. */
    async bulkAddCustomNonNumericTimestampRejectedTest() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        const markerCount = () => this.testDb.get('SELECT COUNT(*) AS count FROM taggings;').count;
        const initialCount = markerCount();

        const badEntries = ['"5abc"', '"5s"', '""', '" "', 'true', '[5]', '{}', 'null', '1e400']
            .flatMap(bad => [`{ "start" : ${bad}, "end" : 10000 }`, `{ "start" : 1000, "end" : ${bad} }`])
            .map(entry => `"${season.Episode3.Id}" : ${entry}`);
        badEntries.push(`"${season.Episode3.Id}abc" : { "start" : 1000, "end" : 10000 }`);

        for (const badEntry of badEntries) {
            const form = new FormData();
            form.append('id', season.Id);
            form.append('type', 'intro');
            form.append('resolveType', BulkMarkerResolveType.Fail);
            form.append('markers', `{ "${season.Episode1.Id}" : { "start" : 0, "end" : 5000 }, ${badEntry} }`);

            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await new Promise(resolve => {
                form.submit('http://localhost:3233/add_custom', (err, res) => {
                    if (err) throw err;
                    resolve(res);
                });
            });

            response.resume();
            TestHelpers.verify(response.statusCode === 400,
                `Expected add_custom with '${badEntry}' to return 400, found ${response.statusCode}.`);
            TestHelpers.verify(markerCount() === initialCount, `Expected add_custom with '${badEntry}' to not add any markers.`);
        }
    }

    /**
     * Ensure numeric strings and fractional timestamps are still accepted, but are converted to integers. */
    bulkAddCustomTimestampsConvertedToIntegersTest() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        return this.#verifyCustomBulkAdd(
            season.Id,
            {
                [season.Episode1.Id] : { start : '9000', end : '10000' },
                [season.Episode3.Id] : { start : 1000.7, end : 12000.2 },
            },
            BulkMarkerResolveType.Fail,
            true /*expectApply*/,
            false /*expectConflict*/,
            [
                { id : TestBase.NextMarkerIndex,     start : 9000, end : 10000, index : 0 },
                this.#testMarkerFromTestData(season.Episode2.Marker1, 0),
                { id : TestBase.NextMarkerIndex + 1, start : 1000, end : 12000, index : 0 }
            ]
        );
    }

    /**
     * Bulk add with an unknown marker type should be rejected. */
    async bulkAddInvalidMarkerTypeRejectedTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.BulkAdd, {
            id : episode.Id,
            start : 0,
            end : 10000,
            type : 'NotAMarkerType',
            final : 0,
            resolveType : BulkMarkerResolveType.Fail,
            ignored : '',
        }, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'bulk_add with unknown marker type');
    }

    /**
     * Bulk-adding markers at the EXACT same timestamps as an existing marker should be flagged as a conflict
     * under BulkMarkerResolveType.Fail - the existing marker remains untouched. */
    async bulkAddIdenticalMarkerTimingsReportedAsConflictTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode1;
        const existing = episode.Marker1;

        // Try to bulk-add an intro at the EXACT same range as the existing marker.
        const result = await this.send(PostCommands.BulkAdd, {
            id : episode.Id,
            start : existing.Start,
            end : existing.End,
            type : 'intro',
            final : 0,
            resolveType : BulkMarkerResolveType.Fail,
            ignored : '',
        });

        TestHelpers.verify(result.applied === false,
            `Expected bulk_add to be rejected for identical timings under Fail resolve, found ${JSON.stringify(result)}.`);

        // Verify the existing marker is untouched.
        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const markers = markerMap[episode.Id] || [];
        TestHelpers.verify(markers.length === 1,
            `Expected exactly 1 marker after failed bulk add, found ${markers.length}.`);
        TestHelpers.verify(markers[0].start === existing.Start && markers[0].end === existing.End,
            `Expected existing marker timings preserved, found ${JSON.stringify(markers[0])}.`);
    }

    /**
     * Bulk-adding with every episode in the ignored list should apply zero markers cleanly. */
    async bulkAddAllEpisodesIgnoredAppliesZeroMarkersTest() {
        const season = TestBase.DefaultMetadata.Show3.Season1;
        const allEpisodes = [season.Episode1.Id, season.Episode2.Id];

        const result = await this.send(PostCommands.BulkAdd, {
            id : season.Id,
            start : 0,
            end : 1000,
            type : 'intro',
            final : 0,
            resolveType : BulkMarkerResolveType.Fail,
            ignored : allEpisodes.join(','),
        });

        // With every episode ignored, the bulk add should still complete successfully but add nothing.
        const addedCount = Object.values(result.episodeMap || {}).filter(e => e.isAdd && e.changedMarker).length;
        TestHelpers.verify(addedCount === 0,
            `Expected 0 markers added when all episodes are ignored, found ${addedCount}.`);
    }

    /**
     * Run the given function with the duration of an episode temporarily changed.
     * @param {number} episodeId
     * @param {number?} duration
     * @param {() => Promise<void>} fn */
    async #withDuration(episodeId, duration, fn) {
        const setDuration = ms => this.testDb.run('UPDATE media_items SET duration=? WHERE metadata_item_id=?;', [ms, episodeId]);
        setDuration(duration);
        try {
            await fn();
        } finally {
            setDuration(600000); // resetState doesn't touch media_items, so we need to do it ourselves.
        }
    }

    /**
     * Verify that a bulk add to the given season adds a marker to every episode except for
     * the one specified, then removes the added markers.
     * @param {{[episode: string]: { Id: number }}} season
     * @param {number} skippedId
     * @param {number} start
     * @param {number} end
     * @param {number} resolveType
     * @param {boolean} custom
     * @param {string} context */
    async #verifySkipped(season, skippedId, start, end, resolveType, custom, context) {
        const otherIds = [season.Episode1, season.Episode2, season.Episode3].filter(e => e && e.Id !== skippedId).map(e => e.Id);
        const skippedMarkers = () => JSON.stringify(this.testDb.all(
            'SELECT * FROM taggings WHERE metadata_item_id=? ORDER BY id;', [skippedId]));
        const initialMarkers = skippedMarkers();

        const params = { id : season.Id, type : 'credits', resolveType : resolveType };
        const markers = Object.fromEntries([...otherIds, skippedId].map(id => [id, { start, end }]));
        /** @type {SerializedBulkAddResult} */
        const result = await (custom ?
            this.sendBody(PostCommands.BulkAddCustom, { ...params, markers : JSON.stringify(markers) }) :
            this.send(PostCommands.BulkAdd, { ...params, start : start, end : end, ignored : '' }));

        TestHelpers.verify(skippedMarkers() === initialMarkers,
            `[${context}] Expected no changes to the skipped episode, was ${initialMarkers}, now ${skippedMarkers()}`);
        TestHelpers.verify(result.applied, `[${context}] Expected bulk add to apply, found ${JSON.stringify(result)}`);
        TestHelpers.verify(result.ignoredEpisodes.length === 1 && result.ignoredEpisodes[0] === skippedId,
            `[${context}] Expected only ${skippedId} to be ignored, found ${JSON.stringify(result.ignoredEpisodes)}`);

        const { isAdd, changedMarker, deletedMarkers, existingMarkers } = result.episodeMap[skippedId];
        TestHelpers.verify(isAdd === undefined && !changedMarker && !deletedMarkers,
            `[${context}] Expected no changes to be reported for the skipped episode.`);
        TestHelpers.verify(existingMarkers.length === JSON.parse(initialMarkers).length,
            `[${context}] Expected all existing markers of the skipped episode to be reported, found ${existingMarkers.length}`);

        const actions = this.backupDb.get('SELECT COUNT(*) AS count FROM actions WHERE parent_id=?;', [skippedId]).count;
        TestHelpers.verify(actions === 0, `[${context}] Expected no backup entries for the skipped episode, found ${actions}`);

        for (const id of otherIds) {
            const added = result.episodeMap[id].changedMarker;
            TestHelpers.validateMarker(added, 'credits', id, null, null, start, end, null, false, this.testDb);
            await this.send(PostCommands.DeleteMarker, { id : added.id });
        }
    }

    /**
     * Returns minimal marker data from a DefaultMetadata marker.
     * @param {{Id : number, Start : number, End : number, Index : number}} marker
     * @param {number} newIndex
     * @param {number} [startOverride=-1]
     * @param {number} [endOverride=-1]
     * @returns {{id : number, start : number, end : number, index : number}} */
    #testMarkerFromTestData(marker, newIndex, startOverride=-1, endOverride=-1) {
        return {
            id : marker.Id,
            start : startOverride === -1 ? marker.Start : startOverride,
            end : endOverride === -1 ? marker.End : endOverride,
            index : newIndex };
    }

    /**
     * Core routine that validates a bulk add operation applied and returned the expected values.
     * @param {number} metadataId
     * @param {number} start
     * @param {number} end
     * @param {number} resolveType
     * @param {number[]} ignored
     * @param {boolean} expectApply
     * @param {boolean} expectConflict
     * @param {any[]} markersToCheck
     * @param {{[episodeId: number]: any[]}} expectedDeletes */
    async #verifyBulkAdd(metadataId, start, end, resolveType, ignored, expectApply, expectConflict, markersToCheck, expectedDeletes={}) {
        /** @type {SerializedBulkAddResult} */ // TODO: credits
        const result = await this.send(PostCommands.BulkAdd, {
            id : metadataId,
            start : start,
            end : end,
            type : 'intro',
            final : 0,
            resolveType : resolveType,
            ignored : ignored.join(',')
        });
        return this.#verifyBulkAddCore(result, resolveType, expectApply, expectConflict, markersToCheck, expectedDeletes);
    }

    async #verifyCustomBulkAdd(metadataId, markerData, resolveType, expectApply, expectConflict, markersToCheck, expectedDeletes={}) {
        const form = new FormData();
        form.append('id', metadataId);
        form.append('type', 'intro');
        form.append('resolveType', resolveType);
        form.append('markers', JSON.stringify(markerData));

        /** @type {SerializedBulkAddResult} */ // TODO: credits
        const response = await new Promise(resolve => {
            form.submit('http://localhost:3233/add_custom', (err, res) => {
                if (err) throw err;
                resolve(res);
            });
        });

        const rawData = await new Promise((resolve, _) => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(gunzipSync(Buffer.concat(chunks)).toString('utf8')));
        });

        const result = JSON.parse(rawData);
        return this.#verifyBulkAddCore(result, resolveType, expectApply, expectConflict, markersToCheck, expectedDeletes);
    }

    /**
     * @param {SerializedBulkAddResult} result */
    #verifyBulkAddCore(result, resolveType, expectApply, expectConflict, markersToCheck, expectedDeletes) {
        /* eslint-disable max-len */
        const expectedMarkerCount = markersToCheck.reduce((sum, marker) => sum + (marker.deleted ? 0 : 1), 0);
        TestHelpers.verify(result, `Expected success response from bulk_add, found ${result}.`);
        TestHelpers.verify(result.applied === true || result.applied === false, `Expected result.applied to be true or false, found ${result.applied}`);
        const c = result.notAppliedReason;
        TestHelpers.verify(expectConflict ? (typeof c === 'string') : !Object.prototype.hasOwnProperty.call(result, 'notAppliedReason'), `Expected result.notAppliedReason to be a string or not present, found "${c}"`);
        TestHelpers.verify(result.episodeMap, `Expected episodeMap in bulk_add response, found nothing.`);
        const episodeMap = result.episodeMap;
        let totalMarkerCount = 0;
        for (const episodeApplyInfo of Object.values(episodeMap)) {
            TestHelpers.verify(episodeApplyInfo.episodeData, `Expected episodeMap to have episodeData, found ${episodeApplyInfo.episodeData}`);
            TestHelpers.verify(episodeApplyInfo.existingMarkers instanceof Array, `Expected episodeMap to have an array of existingMarkers, found ${episodeApplyInfo.existingMarkers}`);
            totalMarkerCount += episodeApplyInfo.existingMarkers.length;
            const expectChanged = !result.ignoredEpisodes ||result.ignoredEpisodes.indexOf(episodeApplyInfo.episodeData.metadataId) === -1;
            if (expectApply && expectChanged && resolveType !== BulkMarkerResolveType.Ignore) {
                TestHelpers.verify(episodeApplyInfo.changedMarker, `Expected a changed marker to be present after bulk_add apply, found ${episodeApplyInfo.changedMarker}`);
                TestHelpers.verify(episodeApplyInfo.isAdd === true || episodeApplyInfo.isAdd === false, `Expected isAdd to be true or false after bulk_add apply, found ${episodeApplyInfo.isAdd}`);
            } else if (!expectChanged) {
                TestHelpers.verify(!episodeApplyInfo.changedMarker, `Episode is in ignore list, but found a changed marker: ${episodeApplyInfo.changedMarker}`);
            }

            if (expectedDeletes[episodeApplyInfo.episodeData.metadataId]) {
                const expectedDeleted = expectedDeletes[episodeApplyInfo.episodeData.metadataId];
                const deleted = episodeApplyInfo.deletedMarkers;
                TestHelpers.verify(expectedDeleted.length === deleted.length, `Expected ${expectedDeleted.length} deleted markers for this episode, found ${deleted.length}`);
            }
        }

        TestHelpers.verify(totalMarkerCount === expectedMarkerCount, `Expected to find ${expectedMarkerCount} markers after bulk action, found ${totalMarkerCount}`);

        for (const marker of markersToCheck) {
            TestHelpers.validateMarker(marker, null, null, null, null, marker.start, marker.end, marker.index, null, this.testDb, marker.deleted);
        }
        /* eslint-enable */

        return result;
    }
}

export default BulkAddTest;
