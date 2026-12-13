import { BaseLog, ConsoleLog } from '../../Shared/ConsoleLog.js';
import { BulkMarkerResolveType, MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { MarkerEnum } from '../../Shared/MarkerType.js';
import { PostCommands } from '../../Shared/PostCommands.js';

import { ExtraData, PlexQueries } from '../../Server/PlexQueryManager.js';

import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

/**
 * @typedef {{ intros: string?, credits: string?, commercials: string?, url: string }} PartMarkerData
 */

/** What Plex stores in a media part's pv:credits when it was analyzed, but no credits were found. */
const EmptyCredits = '{"MediaPartMarkersArray":{"attributeName":"credits","version":4}}';

/** Extra data that doesn't have anything to do with markers. Shouldn't be touched when writing marker data. */
const BaseExtraData = '{"pv:version":"5","url":"pv%3Aversion=5"}';

/** Extra data that we can't add marker data to. */
const UnusableExtraData = [
    '',
    null,
    ' ',
    'pv%3Aversion=5',             // Legacy (PMS <1.40) format
    '{"pv:version":"5"',          // Truncated JSON
    '{"pv:version":"\\ud800"}', // Can't be url-encoded
    'null',
    'true',
    '5',
    '"pv:version"',
    '["pv:version"]',
];

/**
 * Verifies that marker changes are mirrored to media_parts.extra_data when the writeExtraData setting is
 * enabled, and that the data we write matches what Plex itself writes.
 */
class ExtraDataTest extends TestBase {
    /** @type {() => void} */
    #restoreLegacyExtraData;

    constructor() {
        super();
        this.testMethods = [
            this.addWritesPlexFormat,
            this.addFinalCreditsIsMarkedFinal,
            this.addKeepsExistingCommercials,
            this.editUpdatesExtraData,
            this.resolvedEditUpdatesExtraData,
            this.deleteClearsExtraData,
            this.bulkAddUpdatesExtraData,
            this.bulkShiftUpdatesExtraData,
            this.bulkDeleteUpdatesExtraData,
            this.deleteAllUpdatesExtraData,
            this.disabledSettingDoesNotWriteExtraData,
            this.unrelatedDataIsPreserved,
            this.unusableExtraDataIsSkipped,
            this.malformedMarkerDataIsReplaced,
            this.validationIsNotReusedAcrossDatabases,
            this.legacyFormatIsRedetectedOnReconnect,
            this.legacyFormatIgnoresMarkersWithoutExtraData,
            this.legacyDatabaseDoesNotWriteExtraData,
            this.plexMarkerDataAllowsWriting,
            this.unexpectedMarkerDataPreventsWriting,
            this.restorePurgesUpdatesExtraData,
            this.restorePurgesWithMergeUpdatesExtraData,
            this.failingItemDoesNotBlockOtherItems,
            this.commercialMarkersAreNotFinal,
        ];
    }

    className() { return 'ExtraDataTest'; }

    async testMethodSetup() {
        // The default test database only has media parts for a handful of items.
        this.testDb.run(`INSERT INTO media_parts (media_item_id, extra_data)
            SELECT id, '' FROM media_items WHERE id NOT IN (SELECT media_item_id FROM media_parts);`);
        this.#restoreLegacyExtraData = this.useModernExtraData();
        await this.#setWriteExtraData(true);
    }

    async testMethodTeardown() {
        await this.#setWriteExtraData(false);
        this.#restoreLegacyExtraData?.();
    }

    /**
     * Intro markers should be written using the same format as Plex, and only for the item that changed. */
    async addWritesPlexFormat() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.addMarker(episodeId, 1000, 5000, 'intro');

        const parts = this.#partData(episodeId);
        TestHelpers.verify(parts.length === 2, `Expected the test episode to have 2 media parts, found ${parts.length}.`);
        for (const part of parts) {
            this.#verifyValue(part.intros,
                '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                '"MediaPartMarker":[{"startTimeOffset":1000,"endTimeOffset":5000}]}}', 'intros');
            this.#verifyValue(part.credits, EmptyCredits, 'credits');
            this.#verifyValue(part.commercials, undefined, 'commercials');

            // Plex also stores a url-encoded version of all keys
            const encoded = ExtraDataTest.#plexUrlEncode;
            const expectedUrl = `pv%3Acredits=${encoded(part.credits)}&pv%3Aintros=${encoded(part.intros)}&pv%3Aversion=5`;
            this.#verifyValue(part.url, expectedUrl, 'url');
        }

        this.#verifyUntouched([episodeId]);
    }

    /**
     * Credits that go to the end of the item should be marked as final. */
    async addFinalCreditsIsMarkedFinal() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode3.Id;
        await this.addMarker(episodeId, 500000, 550000, 'credits');
        await this.addMarker(episodeId, 560000, 600000, 'credits', true /*final*/);

        const [part] = this.#partData(episodeId);
        this.#verifyValue(part.credits,
            '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,"MediaPartMarker":[' +
            '{"startTimeOffset":500000,"endTimeOffset":550000},{"startTimeOffset":560000,"endTimeOffset":600000,"final":true}]}}',
            'credits');
        this.#verifyValue(part.intros, '', 'intros');
    }

    /**
     * Changing one marker shouldn't lose data for the other markers of the item, including commercials. */
    async addKeepsExistingCommercials() {
        const movie = TestBase.DefaultMetadata.Movie2;
        await this.editMarker(movie.Marker1.Id, movie.Marker1.Start, movie.Marker1.End - 1000, 'intro');

        const [part] = this.#partData(movie.Id);
        this.#verifyValue(part.intros,
            '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
            `"MediaPartMarker":[{"startTimeOffset":${movie.Marker1.Start},"endTimeOffset":${movie.Marker1.End - 1000}}]}}`, 'intros');
        this.#verifyValue(part.credits,
            '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,"MediaPartMarker":[' +
            `{"startTimeOffset":${movie.Marker2.Start},"endTimeOffset":${movie.Marker2.End}},` +
            `{"startTimeOffset":${movie.Marker3.Start},"endTimeOffset":${movie.Marker3.End},"final":true}]}}`, 'credits');
        this.#verifyValue(part.commercials,
            '{"MediaPartMarkersArray":{"attributeName":"commercials","version":-1,' +
            `"MediaPartMarker":[{"startTimeOffset":${movie.Marker4.Start},"endTimeOffset":${movie.Marker4.End}}]}}`, 'commercials');
    }

    /**
     * Editing a marker's timestamps and type should be reflected in the media part. */
    async editUpdatesExtraData() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        await this.editMarker(episode.Marker1.Id, 20000, 50000, 'credits');

        for (const part of this.#partData(episode.Id)) {
            this.#verifyValue(part.intros, '', 'intros');
            this.#verifyValue(part.credits,
                '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,' +
                '"MediaPartMarker":[{"startTimeOffset":20000,"endTimeOffset":50000}]}}', 'credits');
        }

        this.#verifyUntouched([episode.Id]);
    }

    /**
     * Editing a marker that merges other markers into it should update the item's media parts. Absorbing
     * the final credits marker makes the edited marker final. */
    async resolvedEditUpdatesExtraData() {
        const movie = TestBase.DefaultMetadata.Movie2;
        const result = await this.send(PostCommands.EditMarker, {
            id : movie.Marker2.Id,
            type : 'credits',
            start : movie.Marker2.Start,
            end : movie.Marker3.Start + 1000,
            final : 0,
            resolveType : BulkMarkerResolveType.Merge,
        });
        TestHelpers.verify(result.deletedMarkers?.length === 1,
            `Expected the final credits to be merged, found ${JSON.stringify(result)}.`);

        const [part] = this.#partData(movie.Id);
        this.#verifyValue(part.credits,
            '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,"MediaPartMarker":[' +
            `{"startTimeOffset":${movie.Marker2.Start},"endTimeOffset":${movie.Marker3.End},"final":true}]}}`, 'credits');
        this.#verifyValue(part.commercials,
            '{"MediaPartMarkersArray":{"attributeName":"commercials","version":-1,' +
            `"MediaPartMarker":[{"startTimeOffset":${movie.Marker4.Start},"endTimeOffset":${movie.Marker4.End}}]}}`, 'commercials');
        this.#verifyUntouched([movie.Id]);
    }

    /**
     * Deleting the only marker of an item should leave the media part without any markers. */
    async deleteClearsExtraData() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        await this.send(PostCommands.DeleteMarker, { id : episode.Marker1.Id });
        this.#verifyNoMarkerData(episode.Id);
        this.#verifyUntouched([episode.Id]);
    }

    /**
     * Bulk adding markers should update every episode that got a marker, but not the ones that were ignored. */
    async bulkAddUpdatesExtraData() {
        const show = TestBase.DefaultMetadata.Show1;
        const result = await this.send(PostCommands.BulkAdd, {
            id : show.Season1.Id,
            start : 100000,
            end : 110000,
            type : 'credits',
            resolveType : BulkMarkerResolveType.Fail,
            ignored : show.Season1.Episode3.Id,
        });

        TestHelpers.verify(result.applied, `Expected bulk add to be applied.`);
        for (const episodeId of [show.Season1.Episode1.Id, show.Season1.Episode2.Id]) {
            for (const part of this.#partData(episodeId)) {
                this.#verifyValue(part.credits,
                    '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,' +
                    '"MediaPartMarker":[{"startTimeOffset":100000,"endTimeOffset":110000}]}}', 'credits');
            }
        }

        this.#verifyUntouched([show.Season1.Episode1.Id, show.Season1.Episode2.Id]);
    }

    /**
     * Shifting markers should update the media parts of all shifted episodes. */
    async bulkShiftUpdatesExtraData() {
        const show = TestBase.DefaultMetadata.Show3;
        const result = await this.send(PostCommands.ShiftMarkers, {
            id : show.Season1.Id,
            startShift : 3000,
            endShift : 3000,
            applyTo : MarkerEnum.Intro,
            force : 1,
            ignored : '',
        });

        TestHelpers.verify(result.applied, `Expected shift to be applied.`);
        for (const episode of [show.Season1.Episode1, show.Season1.Episode2]) {
            const [part] = this.#partData(episode.Id);
            this.#verifyValue(part.intros,
                '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,"MediaPartMarker":[' +
                `{"startTimeOffset":${episode.Marker1.Start + 3000},"endTimeOffset":${episode.Marker1.End + 3000}}]}}`, 'intros');
        }

        this.#verifyUntouched([show.Season1.Episode1.Id, show.Season1.Episode2.Id]);
    }

    /**
     * Bulk deleting should clear out the deleted marker types, and keep the rest. */
    async bulkDeleteUpdatesExtraData() {
        const show = TestBase.DefaultMetadata.Show3;

        // Make sure the items have their current markers written first.
        await this.send(PostCommands.ShiftMarkers, {
            id : show.Id, startShift : 1000, endShift : 1000, applyTo : MarkerEnum.All, force : 1, ignored : '' });

        const episode = show.Season1.Episode2;
        let [part] = this.#partData(episode.Id);
        TestHelpers.verify(part.intros.includes('MediaPartMarker') && part.credits.includes('MediaPartMarker'),
            `Expected the episode to have intros and credits before deleting, found ${JSON.stringify(part)}`);

        await this.send(PostCommands.BulkDelete, { id : show.Season1.Id, dryRun : 0, applyTo : MarkerEnum.Credits, ignored : '' });

        [part] = this.#partData(episode.Id);
        this.#verifyValue(part.credits, EmptyCredits, 'credits');
        this.#verifyValue(part.intros,
            '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,"MediaPartMarker":[' +
            `{"startTimeOffset":${episode.Marker1.Start + 1000},"endTimeOffset":${episode.Marker1.End + 1000}}]}}`, 'intros');
    }

    /**
     * Deleting all markers in a library should clear out marker data for the items that had markers. */
    async deleteAllUpdatesExtraData() {
        const movie = TestBase.DefaultMetadata.Movie2;

        // Make sure the item has its current markers written first.
        await this.editMarker(movie.Marker1.Id, movie.Marker1.Start, movie.Marker1.End - 1000, 'intro');
        TestHelpers.verify(this.#partData(movie.Id)[0].commercials, `Expected the movie to have commercials before deleting everything.`);

        await this.send(PostCommands.Nuke, { sectionId : 2, deleteType : MarkerEnum.All });
        this.#verifyNoMarkerData(movie.Id);
        this.#verifyNoMarkerData(TestBase.DefaultMetadata.Movie3.Id);

        // Movie1 never had any markers, and TV shows are in a different library
        this.#verifyUntouched([movie.Id, TestBase.DefaultMetadata.Movie3.Id]);
    }

    /**
     * Nothing should be written to media parts if the setting is disabled. */
    async disabledSettingDoesNotWriteExtraData() {
        await this.#setWriteExtraData(false);
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        await this.addMarker(TestBase.DefaultMetadata.Show1.Season1.Episode1.Id, 1000, 5000, 'intro');
        await this.editMarker(episode.Marker1.Id, 20000, 50000, 'credits');
        await this.send(PostCommands.DeleteMarker, { id : episode.Marker1.Id });
        this.#verifyUntouched([]);
    }

    /**
     * Adding and then removing a marker should leave the media part exactly how Plex wrote it,
     * including the url-encoded copy of the data, which is stricter than the standard encodeURIComponent. */
    async unrelatedDataIsPreserved() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode3.Id;
        const data = {
            'ma:container' : 'mkv',
            'ma:requiredBandwidths' : '128,128',
            'pv:chapters' : `{"Chapters":{"Chapter":[{"name":"It's (1.5) *new*!","start":0.0,"end":8.008000000000001}]}}`,
            'pv:credits' : EmptyCredits,
            'pv:deepAnalysisDate' : '1421106410',
            'pv:intros' : '',
        };

        const encoded = ExtraDataTest.#plexUrlEncode;
        data.url = Object.keys(data).map(key => `${encoded(key)}=${encoded(data[key])}`).join('&');
        TestHelpers.verify(data.url.includes('8%2E008000000000001') && data.url.includes('It%27s%20%281%2E5%29%20%2Anew%2A%21'),
            `Test url isn't encoded as expected: ${data.url}`);

        const original = JSON.stringify(data);
        this.testDb.run(`UPDATE media_parts SET extra_data=? WHERE media_item_id IN
            (SELECT id FROM media_items WHERE metadata_item_id=?);`, [original, episodeId]);

        const marker = await this.addMarker(episodeId, 1000, 5000, 'intro');
        const withIntro = this.#rawPartData(episodeId);
        TestHelpers.verify(withIntro !== original && withIntro.includes('startTimeOffset'), `Expected intro to be written: ${withIntro}`);

        await this.send(PostCommands.DeleteMarker, { id : marker.id });
        const afterDelete = this.#rawPartData(episodeId);
        TestHelpers.verify(afterDelete === original,
            `Expected extra_data to match the original.
		Expected: ${original}
		Actual:   ${afterDelete}`);
    }

    /**
     * If a media part's existing data can't be parsed, leave it alone, but still update every other part. */
    async unusableExtraDataIsSkipped() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        const badPart = this.#partIds(season.Episode2.Id)[0];
        const goodParts = [season.Episode1, season.Episode2, season.Episode3].flatMap(episode => this.#partIds(episode.Id))
            .filter(id => id !== badPart);
        TestHelpers.verify(goodParts.length === 4, `Expected 4 other media parts in the season, found ${goodParts.length}.`);

        for (const [index, extraData] of UnusableExtraData.entries()) {
            this.testDb.run('UPDATE media_parts SET extra_data=? WHERE id=?;', [extraData, badPart]);
            const start = 100000 + (index * 10000);
            const warnings = BaseLog.getHitCount(ConsoleLog.Level.Warn);
            const errors = BaseLog.getHitCount(ConsoleLog.Level.Error);
            const result = await this.send(PostCommands.BulkAdd, {
                id : season.Id,
                start : start,
                end : start + 5000,
                type : 'credits',
                resolveType : BulkMarkerResolveType.Fail,
                ignored : '',
            });

            const context = `with extra_data ${JSON.stringify(extraData)}`;
            TestHelpers.verify(result.applied, `Expected bulk add to be applied ${context}.`);
            this.#verifyValue(this.#partFromId(badPart), extraData, `skipped part ${context}`);
            for (const partId of goodParts) {
                const actual = this.#partFromId(partId);
                TestHelpers.verify(JSON.parse(actual)['pv:credits']?.includes(`"startTimeOffset":${start},"endTimeOffset":${start + 5000}`),
                    `Expected part ${partId} to be updated ${context}, found ${actual}`);
            }

            this.#verifyValue(BaseLog.getHitCount(ConsoleLog.Level.Warn) - warnings, 1, `warning count ${context}`);
            this.#verifyValue(BaseLog.getHitCount(ConsoleLog.Level.Error) - errors, 0, `error count ${context}`);
        }

        // Once Plex fixes the part, we should start writing to it again.
        this.testDb.run('UPDATE media_parts SET extra_data=? WHERE id=?;', [BaseExtraData, badPart]);
        await this.send(PostCommands.DeleteMarker, { id : season.Episode2.Marker1.Id });
        const [repaired, other] = this.#partIds(season.Episode2.Id).map(id => this.#partFromId(id));
        this.#verifyValue(repaired, other, 'repaired part');
    }

    /**
     * Unlike the above, only the marker attributes being missing or malformed isn't a problem, as we overwrite them. */
    async malformedMarkerDataIsReplaced() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const [badPart, goodPart] = this.#partIds(episodeId);
        let end = 5000;
        for (const extraData of [
            '{"pv:version":"5"}',
            '{"pv:commercials":[],"pv:credits":null,"pv:intros":"{","pv:version":"5","url":5}',
            '{"pv:commercials":"null","pv:credits":7,"pv:intros":{"MediaPartMarkersArray":null},"pv:version":"5","url":""}',
        ]) {
            this.testDb.run('UPDATE media_parts SET extra_data=? WHERE id=?;', [extraData, badPart]);
            await this.addMarker(episodeId, end - 2000, end, 'intro');
            const expected = this.#partFromId(goodPart);
            TestHelpers.verify(JSON.parse(expected)['pv:intros']?.includes(`"endTimeOffset":${end}}`),
                `Expected the other part to be updated, found ${expected}`);
            this.#verifyValue(this.#partFromId(badPart), expected, `part with ${extraData}`);
            end += 5000;
        }
    }

    /**
     * Validating existing extra_data shouldn't be cached across database connections. Once the server reconnects
     * (e.g. after a soft restart or switching databases), the new database's data must be validated before we write to it. */
    async validationIsNotReusedAcrossDatabases() {
        // Setup already validated the (empty) marker data of the current connection.
        await this.#setWriteExtraData(false);
        const movie = TestBase.DefaultMetadata.Movie1;
        this.testDb.run('UPDATE media_parts SET extra_data=? WHERE id=?;',
            ['{"pv:intros":"{bad","pv:version":"5","url":"pv%3Aintros=%7Bbad&pv%3Aversion=5"}', this.#partIds(movie.Id)[0]]);
        await this.suspend();
        await this.resume();

        const errors = BaseLog.getHitCount(ConsoleLog.Level.Error);
        const config = await this.send(PostCommands.GetConfig);
        config.writeExtraData.value = true;
        await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        this.#verifyValue(BaseLog.getHitCount(ConsoleLog.Level.Error) - errors, 1, 'error count when enabling writeExtraData');

        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.addMarker(episodeId, 1000, 5000, 'intro');
        for (const partId of this.#partIds(episodeId)) {
            this.#verifyValue(this.#partFromId(partId), BaseExtraData, `part ${partId} of episode ${episodeId}`);
        }
    }

    /**
     * Whether the database uses the legacy extra_data format must be determined again when reconnecting, since
     * PMS might have been upgraded while suspended, or the database path might now point to a different database. */
    async legacyFormatIsRedetectedOnReconnect() {
        // Pretend the last database we connected to used the legacy format. The test database uses the modern one.
        ExtraData.isLegacy = true;
        await this.suspend();
        await this.resume();
        TestHelpers.verify(!ExtraData.isLegacy, `Expected a database with JSON extra_data to not be treated as legacy after resuming.`);

        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const marker = await this.addMarker(episodeId, 1000, 5000, 'intro');
        this.#verifyValue(this.testDb.get('SELECT extra_data FROM taggings WHERE id=?;', [marker.id]).extra_data,
            ExtraData.Intro, 'new marker');
        for (const part of this.#partData(episodeId)) {
            TestHelpers.verify(part.intros?.includes('"startTimeOffset":1000,"endTimeOffset":5000'),
                `Expected writeExtraData to still be enabled after resuming, found intros ${part.intros}`);
        }
    }

    /**
     * Markers without extra_data (e.g. commercials, or Plex's placeholder rows) say nothing about the format the
     * database uses, so they shouldn't make a legacy database look like a PMS 1.40+ one. */
    async legacyFormatIgnoresMarkersWithoutExtraData() {
        await this.#setWriteExtraData(false);
        this.#restoreLegacyExtraData();
        for (const marker of this.testDb.all('SELECT id, text, extra_data FROM taggings WHERE tag_id=1;')) {
            this.testDb.run('UPDATE taggings SET extra_data=? WHERE id=?;',
                [ExtraData.get(marker.text, marker.extra_data?.includes('final') ? 1 : 0), marker.id]);
        }

        // Make sure the first marker the server sees doesn't have any extra_data.
        const firstId = this.testDb.get('SELECT MIN(id) AS id FROM taggings WHERE tag_id=1;').id;
        for (const extraData of [null, '']) {
            this.testDb.run('UPDATE taggings SET extra_data=? WHERE id=?;', [extraData, firstId]);
            ExtraData.isLegacy = false;
            await this.suspend();
            await this.resume();
            TestHelpers.verify(ExtraData.isLegacy,
                `Expected a legacy database to be detected when the first marker has extra_data ${JSON.stringify(extraData)}.`);
        }
    }

    /**
     * Enabling writeExtraData for a legacy database must not result in anything being written to media parts,
     * including when the first marker the server sees has no extra_data. */
    async legacyDatabaseDoesNotWriteExtraData() {
        await this.#setWriteExtraData(false);
        this.#restoreLegacyExtraData();
        for (const marker of this.testDb.all('SELECT id, text, extra_data FROM taggings WHERE tag_id=1;')) {
            this.testDb.run('UPDATE taggings SET extra_data=? WHERE id=?;',
                [ExtraData.get(marker.text, marker.extra_data?.includes('final') ? 1 : 0), marker.id]);
        }

        const firstId = this.testDb.get('SELECT MIN(id) AS id FROM taggings WHERE tag_id=1;').id;
        this.testDb.run('UPDATE taggings SET extra_data=NULL WHERE id=?;', [firstId]);
        ExtraData.isLegacy = false;
        await this.suspend();
        await this.resume();

        const config = await this.send(PostCommands.GetConfig);
        config.writeExtraData.value = true;
        await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(!PlexQueries.shouldWriteExtraData(), `Expected writeExtraData to not be enabled for a legacy database.`);

        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        await this.addMarker(TestBase.DefaultMetadata.Show1.Season1.Episode1.Id, 1000, 5000, 'intro');
        await this.editMarker(episode.Marker1.Id, 20000, 50000, 'credits');
        this.#verifyUntouched([]);
    }

    /**
     * Existing marker data in the format Plex writes shouldn't prevent writeExtraData from being enabled. */
    async plexMarkerDataAllowsWriting() {
        const movie = TestBase.DefaultMetadata.Movie1;
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode3.Id;
        await this.#seedAndEnable(movie.Id, ExtraDataTest.#markerExtraData({
            intros : '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                '"MediaPartMarker":[{"startTimeOffset":1000,"endTimeOffset":5000}]}}',
            credits : '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,"MediaPartMarker":[' +
                '{"startTimeOffset":500000,"endTimeOffset":550000},{"startTimeOffset":560000,"endTimeOffset":600000,"final":true}]}}',
            commercials : '{"MediaPartMarkersArray":{"attributeName":"commercials","version":-1,' +
                '"MediaPartMarker":[{"startTimeOffset":300000,"endTimeOffset":330000}]}}',
        }), { [episodeId] : ExtraDataTest.#markerExtraData({ intros : '', credits : EmptyCredits }) });

        TestHelpers.verify(PlexQueries.shouldWriteExtraData(), `Expected writeExtraData to be enabled with Plex-style marker data.`);
        const targetId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.addMarker(targetId, 1000, 5000, 'intro');
        for (const part of this.#partData(targetId)) {
            this.#verifyValue(part.intros,
                '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                '"MediaPartMarker":[{"startTimeOffset":1000,"endTimeOffset":5000}]}}', 'intros');
        }
    }

    /**
     * Marker data that isn't in the format we expect should prevent writeExtraData from being enabled,
     * since we don't know whether what we write would be understood by Plex. */
    async unexpectedMarkerDataPreventsWriting() {
        const movieId = TestBase.DefaultMetadata.Movie1.Id;
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const intro = '{"startTimeOffset":1000,"endTimeOffset":5000}';
        for (const markerData of [
            { intros : `{"MediaPartMarkersArray":{"attributeName":"credits","version":5,"MediaPartMarker":[${intro}]}}` },
            { intros : `{"MediaPartMarkerList":{"attributeName":"intros","version":5,"MediaPartMarker":[${intro}]}}` },
            { intros : `{"MediaPartMarkersArray":{"attributeName":"intros","version":5,"MediaPartMarker":[${intro}],"extra":1}}` },
            { intros : `{"MediaPartMarkersArray":{"attributeName":"intros","version":"5","MediaPartMarker":[${intro}]}}` },
            { intros : '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,"MediaPartMarker":[]}}' },
            { intros : '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,"MediaPartMarker":[{"startTimeOffset":"1000"}]}}' },
            { credits : '{"MediaPartMarkersArray":{"attributeName":"credits","version":4,' +
                '"MediaPartMarker":[{"startTimeOffset":1000,"endTimeOffset":5000,"final":1}]}}' },
            { commercials : `{"MediaPartMarkersArray":{"attributeName":"ads","version":-1,"MediaPartMarker":[${intro}]}}` },
        ]) {
            const extraData = ExtraDataTest.#markerExtraData(markerData);
            const errors = BaseLog.getHitCount(ConsoleLog.Level.Error);
            await this.#seedAndEnable(movieId, extraData);

            const context = `with existing extra_data ${extraData}`;
            this.#verifyValue(BaseLog.getHitCount(ConsoleLog.Level.Error) - errors, 1, `error count ${context}`);
            TestHelpers.verify(!PlexQueries.shouldWriteExtraData(), `Expected writeExtraData to not be enabled ${context}.`);
            const marker = await this.addMarker(episodeId, 1000, 5000, 'intro');
            for (const partId of this.#partIds(episodeId)) {
                this.#verifyValue(this.#partFromId(partId), BaseExtraData, `part ${partId} of episode ${episodeId} ${context}`);
            }

            await this.send(PostCommands.DeleteMarker, { id : marker.id });
        }
    }

    /**
     * Restoring purged markers should update the media parts of every item that got a marker back, including
     * when restoring overwrites an existing marker. */
    async restorePurgesUpdatesExtraData() {
        const season = TestBase.DefaultMetadata.Show1.Season1;
        const overwriting = await this.#createPurgedMarker(season.Episode1.Id, 10000, 30000);
        const restored = await this.#createPurgedMarker(season.Episode3.Id, 20000, 40000);
        await this.send(PostCommands.ServerReload);
        await this.addMarker(season.Episode1.Id, 25000, 50000, 'intro');

        const result = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [overwriting.id, restored.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });

        TestHelpers.verify(result.deletedMarkers[season.Episode1.Id]?.length === 1,
            `Expected the existing marker to be overwritten, found ${JSON.stringify(result.deletedMarkers)}`);
        for (const [episodeId, start, end] of [[season.Episode1.Id, 10000, 30000], [season.Episode3.Id, 20000, 40000]]) {
            for (const part of this.#partData(episodeId)) {
                this.#verifyValue(part.intros,
                    '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                    `"MediaPartMarker":[{"startTimeOffset":${start},"endTimeOffset":${end}}]}}`, `intros of item ${episodeId}`);
            }
        }

        this.#verifyUntouched([season.Episode1.Id, season.Episode3.Id]);
    }

    /**
     * Restoring a purged marker by merging it into an existing marker should update the media parts,
     * even though no new marker is added. */
    async restorePurgesWithMergeUpdatesExtraData() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const purged = await this.#createPurgedMarker(episodeId, 10000, 30000);
        await this.send(PostCommands.ServerReload);
        await this.addMarker(episodeId, 25000, 50000, 'intro');

        const result = await this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purged.id], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Merge,
        });

        TestHelpers.verify(result.modifiedMarkers[episodeId]?.length === 1 && !result.newMarkers[episodeId]?.length,
            `Expected the existing marker to be modified, found ${JSON.stringify(result)}`);
        for (const part of this.#partData(episodeId)) {
            this.#verifyValue(part.intros,
                '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                '"MediaPartMarker":[{"startTimeOffset":10000,"endTimeOffset":50000}]}}', 'intros');
        }

        this.#verifyUntouched([episodeId]);
    }

    /**
     * An item whose media parts can't be updated shouldn't prevent the other items of the same operation from being updated. */
    failingItemDoesNotBlockOtherItems() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const errors = BaseLog.getHitCount(ConsoleLog.Level.Error);
        PlexQueries.syncExtraData([99999 /*Not a real item*/, episode.Id]);
        this.#verifyValue(BaseLog.getHitCount(ConsoleLog.Level.Error) - errors, 1, 'error count');
        for (const part of this.#partData(episode.Id)) {
            this.#verifyValue(part.intros,
                '{"MediaPartMarkersArray":{"attributeName":"intros","version":5,' +
                `"MediaPartMarker":[{"startTimeOffset":${episode.Marker1.Start},"endTimeOffset":${episode.Marker1.End}}]}}`, 'intros');
        }

        this.#verifyUntouched([episode.Id]);
    }

    /**
     * Commercials have no extra_data, which shouldn't make them look like final (credits) markers. */
    commercialMarkersAreNotFinal() {
        const movie = TestBase.DefaultMetadata.Movie2;
        for (const marker of PlexQueries.getBaseTypeMarkers(movie.Id)) {
            const expected = marker.id === movie.Marker3.Id ? 1 : 0;
            this.#verifyValue(marker.final, expected, `final flag of ${marker.marker_type} marker ${marker.id}`);
        }
    }

    /**
     * Add a marker and then remove it directly from the database, like Plex does when an item is re-analyzed.
     * Plex also clears out the marker data from the item's media parts.
     * @param {number} metadataId
     * @param {number} start
     * @param {number} end */
    async #createPurgedMarker(metadataId, start, end) {
        const marker = await this.addMarker(metadataId, start, end, 'intro');
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
        this.testDb.run(`UPDATE media_parts SET extra_data=? WHERE media_item_id IN
            (SELECT id FROM media_items WHERE metadata_item_id=?);`, [BaseExtraData, metadataId]);
        return marker;
    }

    /**
     * Build media part extra_data that contains the given marker data, like Plex does.
     * @param {{ intros?: string, credits?: string, commercials?: string }} markerData */
    static #markerExtraData(markerData) {
        const data = {};
        for (const key of ['commercials', 'credits', 'intros']) {
            if (key in markerData) {
                data[`pv:${key}`] = markerData[key];
            }
        }

        data['pv:version'] = '5';
        const encoded = ExtraDataTest.#plexUrlEncode;
        data.url = Object.keys(data).map(key => `${encoded(key)}=${encoded(data[key])}`).join('&');
        return JSON.stringify(data);
    }

    /**
     * Disable writeExtraData, set the extra_data of the given items' media parts, then reconnect so the new data
     * is validated, and attempt to enable writeExtraData again.
     * @param {number} metadataId
     * @param {string} extraData
     * @param {{[metadataId: number]: string}} [otherItems={}] */
    async #seedAndEnable(metadataId, extraData, otherItems={}) {
        await this.#setWriteExtraData(false);
        for (const [itemId, itemData] of [[metadataId, extraData], ...Object.entries(otherItems)]) {
            this.testDb.run(`UPDATE media_parts SET extra_data=? WHERE media_item_id IN
                (SELECT id FROM media_items WHERE metadata_item_id=?);`, [itemData, itemId]);
        }

        await this.suspend();
        await this.resume();
        const config = await this.send(PostCommands.GetConfig);
        config.writeExtraData.value = true;
        await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
    }

    /**
     * Retrieve the ids of all media parts of the given item.
     * @param {number} metadataId
     * @returns {number[]} */
    #partIds(metadataId) {
        return this.testDb.all(`SELECT mp.id FROM media_parts mp
            INNER JOIN media_items mi ON mp.media_item_id=mi.id WHERE mi.metadata_item_id=? ORDER BY mp.id;`, [metadataId])
            .map(part => part.id);
    }

    /**
     * Retrieve the raw extra_data of the given media part.
     * @param {number} partId
     * @returns {string?} */
    #partFromId(partId) {
        return this.testDb.get('SELECT extra_data FROM media_parts WHERE id=?;', [partId]).extra_data;
    }

    /**
     * URL-encode a value like Plex does. Kept separate from the server's implementation on purpose.
     * @param {string} value */
    static #plexUrlEncode(value) {
        let result = '';
        for (const byte of Buffer.from(String(value), 'utf8')) {
            const char = String.fromCharCode(byte);
            result += /[A-Za-z0-9_~-]/.test(char) ? char : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
        }

        return result;
    }

    /**
     * Retrieve the raw extra_data of the first media part of the given item.
     * @param {number} metadataId
     * @returns {string} */
    #rawPartData(metadataId) {
        return this.testDb.get(`SELECT mp.extra_data FROM media_parts mp
            INNER JOIN media_items mi ON mp.media_item_id=mi.id WHERE mi.metadata_item_id=? ORDER BY mp.id;`, [metadataId]).extra_data;
    }

    /**
     * Enable or disable the writeExtraData setting.
     * @param {boolean} enabled */
    async #setWriteExtraData(enabled) {
        const config = await this.send(PostCommands.GetConfig);
        if (config.writeExtraData.value === enabled) {
            return;
        }

        config.writeExtraData.value = enabled;
        const result = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        TestHelpers.verify(result.success && result.config.writeExtraData.value === enabled,
            `Expected writeExtraData to be ${enabled}, found ${JSON.stringify(result.config?.writeExtraData)}.`);
    }

    /**
     * Retrieve the marker related data for all media parts of the given episode/movie.
     * @param {number} metadataId
     * @returns {PartMarkerData[]} */
    #partData(metadataId) {
        const parts = this.testDb.all(`SELECT mp.extra_data FROM media_parts mp
            INNER JOIN media_items mi ON mp.media_item_id=mi.id WHERE mi.metadata_item_id=? ORDER BY mp.id;`, [metadataId]);
        TestHelpers.verify(parts.length > 0, `Expected item ${metadataId} to have media parts.`);
        return parts.map(part => {
            const data = JSON.parse(part.extra_data);
            return { intros : data['pv:intros'], credits : data['pv:credits'], commercials : data['pv:commercials'], url : data.url };
        });
    }

    /**
     * Ensure the media parts of the given item don't have any marker data.
     * @param {number} metadataId */
    #verifyNoMarkerData(metadataId) {
        for (const part of this.#partData(metadataId)) {
            this.#verifyValue(part.intros, '', 'intros');
            this.#verifyValue(part.credits, EmptyCredits, 'credits');
            this.#verifyValue(part.commercials, undefined, 'commercials');
        }
    }

    /**
     * Ensure that only the media parts of the given items were modified.
     * @param {number[]} changedIds */
    #verifyUntouched(changedIds) {
        const parts = this.testDb.all(`SELECT mp.id, mp.extra_data, mi.metadata_item_id FROM media_parts mp
            INNER JOIN media_items mi ON mp.media_item_id=mi.id;`);
        for (const part of parts) {
            if (!changedIds.includes(part.metadata_item_id)) {
                TestHelpers.verify(part.extra_data === BaseExtraData,
                    `Expected media part ${part.id} of item ${part.metadata_item_id} to be untouched, found ${part.extra_data}`);
            }
        }
    }

    /**
     * @param {string?} actual
     * @param {string?} expected
     * @param {string} name */
    #verifyValue(actual, expected, name) {
        TestHelpers.verify(actual === expected, `Unexpected ${name} data.\n\t\tExpected: ${expected}\n\t\tActual:   ${actual}`);
    }
}

export default ExtraDataTest;
