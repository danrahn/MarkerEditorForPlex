import { join } from 'path';
import { statSync } from 'fs';

import { BulkMarkerResolveType, EpisodeAndMarkerData, EpisodeData, MarkerConflictResolution, MarkerData } from '../Shared/PlexTypes.js';
import { ConsoleLog, ContextualLog } from '../Shared/ConsoleLog.js';
import { MarkerEnum, MarkerType } from '../Shared/MarkerType.js';

import MarkerEditCache from './MarkerEditCache.js';
import { MediaAnalysisWriter } from './MediaAnalysisWriter.js';
import ServerError from './ServerError.js';
import SqliteDatabase from './SqliteDatabase.js';
import TransactionBuilder from './TransactionBuilder.js';

/** @typedef {!import('../Shared/PlexTypes').BulkAddResultEntry} BulkAddResultEntry */
/** @typedef {!import('../Shared/PlexTypes').BulkAddResult} BulkAddResult */
/** @typedef {!import('../Shared/PlexTypes').ChapterData} ChapterData */
/** @typedef {!import('../Shared/PlexTypes').ChapterMap} ChapterMap */
/** @typedef {!import('../Shared/PlexTypes').CustomBulkAddMap} CustomBulkAddMap */
/** @typedef {!import('../Shared/PlexTypes').LibrarySection} LibrarySection */
/** @typedef {!import('../Shared/PlexTypes').MarkerAction} MarkerAction */
/** @typedef {!import('./SqliteDatabase').DbDictParameters} DbDictParameters */

/**
 * @typedef {{ id : number, index : number, start : number, end : number, modified_date : number|null, created_at : number,
 *             parent_id : number, season_id : number, show_id : number, section_id : number, parent_guid : string,
 *             marker_type : string, final : number, user_created : boolean, extra_data?: string }} RawMarkerData
 *
 * @typedef {{ id: number, title: string, title_sort: string, original_title: string, season_count: number,
 *             episode_count: number }} RawShowData
 *
 * @typedef {{ id: number, title: string, index: number, episode_count: number }} RawSeasonData
 *
 * @typedef {{ title: string, index: number, id: number, season: string, season_index: number,
 *             show: string, duration: number, parts: number}} RawEpisodeData
 *
 * @typedef {{ id: number, title: string, title_sort: string, original_title: string, year: number,
 *             edition: string, duration: number }} RawMovieData
 *
 * @typedef {(err: Error?, rows: any[]) => void} MultipleRowQuery
 * @typedef {(err: Error?, rows: RawMarkerData[])} MultipleMarkerQuery
 * @typedef {(err: Error?, row: any) => void} SingleRowQuery
 * @typedef {(err: Error?, row: RawMarkerData) => void} SingleMarkerQuery
 * @typedef {(err: Error?) => void} NoResultQuery
 * @typedef {{ metadata_type : number, section_id : number}} MetadataItemTypeInfo
 * @typedef {{ markers : RawMarkerData[], typeInfo : MetadataItemTypeInfo }} MarkersWithTypeInfo
 * @typedef {{ marker: RawMarkerData, newData: { newStart: number, newEnd: number,
 *             newType: string, newFinal: number, newModified: number }}} ModifiedMarkerDetails
 *
 * @typedef {{newMarkers: RawMarkerData[], identicalMarkers: RawMarkerData[], deletedMarkers: RawMarkerData[],
 *            modifiedMarkers: ModifiedMarkerDetails[], ignoredActions: MarkerAction[]}} BulkRestoreResult
 *
 * @typedef {{ start: number, end: number, marker_type: string, final: number, modified_at: number|null }} MinimalMarkerAction
 *
 * @typedef {{ marker: RawMarkerData, isAdd: boolean, deleted: RawMarkerData[], previous: { start: number, end: number }? }}
 *            SingleMarkerResolveResult The result of adding/editing a single marker with overlap resolution. `marker` is the
 *            added marker if `isAdd` is true, otherwise the edited marker (or the existing marker a new marker was merged
 *            into), with `previous` holding its old timings. `deleted` are the markers that were removed.
 */


const Log = ContextualLog.Create('PlexDB');

/**
 * Plex can add rows with the marker tag that don't have a type or any timestamps to items it has analyzed.
 * They aren't markers, and treating them as one that goes from 0 to 0 means nothing can be added at the
 * very start of the item. Leave them out of anything that works with an item's markers. */
const RealMarkerClause = 'taggings.time_offset IS NOT NULL AND taggings.end_time_offset IS NOT NULL';

/**
 * Whether a marker from start to end overlaps the given marker. Markers that touch (one ends where
 * the other starts) are considered overlapping, regardless of marker type.
 * @param {number} start
 * @param {number} end
 * @param {{ start: number, end: number }} marker */
const markersOverlap = (start, end, marker) => start <= marker.end && end >= marker.start;

/**
 * Throw if a marker from start to end would overlap any of the given markers.
 * @param {{ start: number, end: number }[]} markers
 * @param {number} start
 * @param {number} end
 * @throws {ServerError} */
function throwIfOverlapping(markers, start, end) {
    const overlap = markers.find(marker => markersOverlap(start, end, marker));
    if (overlap) {
        throw new ServerError(`Marker (${start}-${end}) overlaps with existing marker ${overlap.start}-${overlap.end}. ` +
            `The existing marker should be expanded to include this range instead.`, 400);
    }
}

/**
 * extra_data string for different marker types
 * @enum */
const ExtraData = {
    /** @readonly Intro marker */
    Intro           : '{"pv:version":"5","url":"pv%3Aversion=5"}',
    /** @readonly Non-final credit marker */
    Credits         : '{"pv:version":"4","url":"pv%3Aversion=4"}',
    /** @readonly Final credit marker (goes to the end of the media item) */
    CreditsFinal    : '{"pv:final":"1","pv:version":"4","url":"pv%3Afinal=1&pv%3Aversion=4"}',
    /** @readonly Ads/commercials have no extra_data */
    Ad      : null,

    /** @readonly extra_data for PMS <1.40 */
    Legacy : {
        /** @readonly Pre PMS 1.40 Intro marker */
        Intro        : 'pv%3Aversion=5',
        /** @readonly Pre PMS 1.40 non-final credits marker */
        Credits      : 'pv%3Aversion=4',
        /** @readonly Pre PMS 1.40 final credits marker (goes to the end of the media item) */
        CreditsFinal : 'pv%3Afinal=1&pv%3Aversion=4',
        /** @readonly Commercials have no extra_data */
        Ad           : null,
    },

    /**
     * Convert marker type string and final flag to ExtraData type
     * @param {string} markerType Value from MarkerType
     * @param {number} final */
    get : (markerType, final) => {
        const data = ExtraData.isLegacy ? ExtraData.Legacy : ExtraData;
        switch (markerType) {
            case MarkerType.Intro:
                return data.Intro;
            case MarkerType.Ad:
                return data.Ad;
            default:
                return final ? data.CreditsFinal : data.Credits;
        }
    },

    /** Determines whether the user is running an older version of PMS, before extra_data's JSON conversion. Set on boot. */
    isLegacy : false,
};

/**
 * Types of media items
 * @enum */
const MetadataType = {
    /** @readonly */ Invalid : 0,
    /** @readonly */ Movie   : 1,
    /** @readonly */ Show    : 2,
    /** @readonly */ Season  : 3,
    /** @readonly */ Episode : 4,
    /** @readonly */ Artist  : 8,
    /** @readonly */ Album   : 9,
    /** @readonly */ Track   : 10,
};

const MetadataBaseTypes = [MetadataType.Movie, MetadataType.Episode];

/** Helper class used to align RawMarkerData and MarkerAction fields that are
 *  relevant for restoring purged markers. */
class TrimmedMarker {
    static #newMarkerId = -1;
    /** @type {number} */ id;
    /** @type {number} */ parent_id;
    /** @type {number} */ start;
    /** @type {number} */ end;
    /** @type {number} */ index;
    /** @type {number} */ newIndex;
    /** @type {string} */ marker_type;
    /** @type {number} */ final;
    /** @type {number|null} */ modified_date;
    /** @type {boolean} */ user_created;
    /** @type {number} */ created_at;
    /** @type {boolean} */ #isRaw = false;
    /** @type {RawMarkerData} */ #raw;
    getRaw() {
        if (!this.#isRaw) { throw new ServerError('Attempting to access a non-existent raw marker', 500); }

        return this.#raw;
    }

    constructor(id, pid, start, end, index, markerType, final, modified_date, user_created, created_at) {
        this.id = id; this.parent_id = pid; this.start = start; this.end = end; this.index = index;
        this.newIndex = -1; this.marker_type = markerType; this.final = final ? 1 : 0; this.modified_date = modified_date;
        this.user_created = !!user_created; this.created_at = created_at;
    }

    /** Return whether this is an existing marker */
    existing() { return this.id !== TrimmedMarker.#newMarkerId; }

    /** @param {RawMarkerData} marker */
    static fromRaw(marker) {
        const trimmed = new TrimmedMarker(marker.id, marker.parent_id, marker.start, marker.end, marker.index,
            marker.marker_type, marker.final, marker.modified_date, marker.user_created, marker.created_at);
        trimmed.#raw = marker;
        trimmed.#isRaw = true;
        return trimmed;
    }

    /** @param {MarkerAction} action */
    static fromBackup(action) {
        // For the purposes of TrimmedMarker usage, we'll consider the modified date to be either the
        // modified date or the recorded_at date if that's unavailable
        const modifiedAt = action.modified_at || action.recorded_at;
        return new TrimmedMarker(TrimmedMarker.#newMarkerId, action.parent_id, action.start, action.end, -1,
            action.marker_type, action.final, modifiedAt, action.user_created, action.created_at);
    }
}

/**
 * Singleton PlexQueryManager instance.
 * @type {PlexQueryManager}
 * @readonly */
let Instance;

/**
 * The PlexQueryManager handles the underlying queries made to the Plex database to retrieve
 * library, season, show, episode, and marker data.
 */
class PlexQueryManager {
    /**
     * The tag id in the database that represents a marker.
     * @type {number} */
    #markerTagId;

    /** @type {SqliteDatabase} */
    #database;

    /** @type {boolean} */
    #writeExtraData;

    /** The default fields to return for an individual marker, which includes the episode/season/show/section id. */
    #extendedEpisodeMarkerFields = `
    taggings.id,
    taggings.\`index\`,
    taggings.text AS marker_type,
    taggings.time_offset AS start,
    taggings.end_time_offset AS end,
    taggings.created_at,
    taggings.extra_data,
    episodes.id AS parent_id,
    seasons.id AS season_id,
    seasons.parent_id AS show_id,
    seasons.library_section_id AS section_id,
    episodes.guid AS parent_guid
FROM taggings
    INNER JOIN metadata_items episodes ON taggings.metadata_item_id = episodes.id
    INNER JOIN metadata_items seasons ON episodes.parent_id = seasons.id
`;

    /** The default fields to return for an individual movie marker. */
    #extendedMovieMarkerFields = `
    taggings.id,
    taggings.\`index\`,
    taggings.text AS marker_type,
    taggings.time_offset AS start,
    taggings.end_time_offset AS end,
    taggings.created_at,
    taggings.extra_data,
    movies.id AS parent_id,
    -1 AS season_id,
    -1 AS show_id,
    movies.guid AS parent_guid,
    movies.library_section_id AS section_id
FROM taggings
    INNER JOIN metadata_items movies ON taggings.metadata_item_id = movies.id
`;

    /**
     * Creates a new PlexQueryManager instance. This show always be used opposed to creating
     * a PlexQueryManager directly via 'new'.
     * @param {string} databasePath The path to the Plex database. */
    static CreateInstance(databasePath) {
        if (Instance) {
            Log.warn(`Query manager already initialized, we shouldn't be initializing it again`);
            Instance.close();
        }

        Log.info(`Verifying database ${databasePath}...`);
        const dbInfo = statSync(databasePath, { throwIfNoEntry : false });
        if (!dbInfo) {
            throw new ServerError(`Database file "${databasePath}" could not be found.`);
        }

        if (dbInfo.isDirectory()) {
            Log.warn(`Provided database path is a folder, expected the database itself. ` +
                `Looking for database file in "${databasePath}"`);

            const potentialDbPath = join(databasePath, 'com.plexapp.plugins.library.db');
            const dbInfoMaybe = statSync(potentialDbPath, { throwIfNoEntry : false });
            if (!dbInfoMaybe || !dbInfoMaybe.isFile()) {
                Log.error(`Did not find expected database file in "${databasePath}", cannot continue`);
                throw new ServerError('Database file not found.', 500);
            }

            databasePath = potentialDbPath;
        }

        Log.tmi(`File exists. Making sure it's a database.`);

        /** @type {SqliteDatabase} */
        let db;
        try {
            db = SqliteDatabase.OpenDatabase(databasePath, false /*fAllowCreate*/);
        } catch (err) {
            Log.error(`Unable to open database. Are you sure "${databasePath}" exists?`);
            throw ServerError.FromDbError(err);
        }

        Log.tmi(`Opened database, making sure it looks like the Plex database`);
        try {
            Log.tmi(`Checking tags table for marker tag_type`);
            const row = db.get('SELECT id FROM tags WHERE tag_type=12;');
            if (!row) {
                // What's the path forward if/when Plex adds custom extensions to the `taggings` table?
                // Probably some gross solution that invokes shell commands to Plex SQLite.
                Log.error(`PlexQueryManager: tags table exists, but didn't find marker tag. Plex SQLite is required to modify`);
                Log.error(`                  this table, so we cannot continue. Either ensure at least one movie/episode has a`);
                Log.error(`                  marker, or manually run the following using Plex SQLite:`);
                Log.error();
                /* eslint-disable-next-line max-len */
                Log.error(`    INSERT INTO tags (tag_type, created_at, updated_at) VALUES (12, (strftime('%s','now')), (strftime('%s','now')));`);
                Log.error();
                Log.error(`See https://support.plex.tv/articles/repair-a-corrupted-database/ for more information on Plex`);
                Log.error(`SQLite and the database location.`);
                throw new ServerError(`Plex database must contain at least one marker.`, 500);
            }

            Log.tmi(`Checking taggings table for extra_data to determine PMS version.`);

            // Need to check extra_data of a marker to determine whether we should use plain text or JSON strings
            // for markers' extra_data. Ignore markers without extra_data (commercials, placeholder rows), since
            // they don't say anything about the format.
            const marker = db.get(
                `SELECT extra_data FROM taggings WHERE tag_id=? AND extra_data IS NOT NULL AND extra_data <> '' LIMIT 1;`, [row.id]);
            // Always reset, since we might have previously been connected to a different (or not yet upgraded) database.
            ExtraData.isLegacy = false;
            if (!marker) {
                Log.warn('No existing markers with extra_data found. Assuming PMS >=1.40. If you are not running PMS >= 1.40, ' +
                    'DO NOT ADD CUSTOM MARKERS.');
            } else if (marker.extra_data && marker.extra_data[0] !== '{') {
                Log.verbose('PMS < 1.40 detected, falling back to legacy extra_data (non-JSON)');
                ExtraData.isLegacy = true;
            } else {
                Log.verbose('PMS >= 1.40 detected, using JSON for extra_data');
            }

            Log.info('Database verified');
            // Something's gone terribly wrong if we've initiated multiple calls to CreateInstance/Close

            Instance = new PlexQueryManager(db, row.id);
            return Instance;
        } catch (err) {
            Log.error(`Are you sure "${databasePath}" is the Plex database, and has at least one existing marker?`);
            if (err instanceof Error && err.message?.startsWith('SQLITE_CANTOPEN')) {
                Log.error(`\tNOTE: This might be caused by attempting to open a database stored on a network drive.`);
            }

            try {
                db.close();
            } catch { /* We're already failing, don't replace the original error. */ }

            throw ServerError.FromDbError(err);
        }
    }

    /**
     * Determines if the given file path is likely a Plex database.
     * @param {string} databasePath */
    static SmellsLikePlexDB(databasePath) {
        const stats = statSync(databasePath, { throwIfNoEntry : false });
        if (!stats || !stats.isFile()) {
            return false;
        }

        let db;
        try {
            db = SqliteDatabase.OpenDatabase(databasePath, false /*fAllowCreate*/);
            return !!db.get('SELECT id FROM tags WHERE tag_type=12;');
        } catch (err) {
            return false;
        } finally {
            try {
                db?.close();
            } catch { /* Ignore, we already have our answer. */ }
        }
    }

    /** Close the query connection. */
    static Close() {
        Instance?.close();
        Instance = null;
    }

    /**
     * Initializes the query manager. Should only be called via the static CreateInstance.
     * @param {SqliteDatabase} database
     * @param {markerTagId} markerTagId The database tag id that represents markers. */
    constructor(database, markerTagId) {
        this.#database = database;
        this.#markerTagId = markerTagId;
    }

    /** On process exit, close the database connection. */
    close() {
        Log.verbose(`Shutting down Plex database connection...`);
        if (this.#database) {
            try {
                this.#database.close();
                Log.verbose('Shut down Plex database connection.');
            } catch (err) {
                Log.error('Database close failed', err.message);
            }

            this.#database = null;
        }
    }

    markerTagId() { return this.#markerTagId; }
    database() { return this.#database; }

    /** Whether marker changes should also rewrite media_parts.extra_data (effective value, not just the config setting). */
    shouldWriteExtraData() { return !!this.#writeExtraData && !ExtraData.isLegacy; }

    /**
     * Rewrite the marker data stored in media_parts.extra_data so it matches the current markers of the given
     * items. No-op if writeExtraData isn't enabled. This never throws, since it's called after the markers
     * themselves have already been changed, and failing here shouldn't fail (or hide) the main operation.
     * @param {Iterable<number|string>} metadataIds Ids of the episodes/movies whose markers changed. */
    syncExtraData(metadataIds) {
        if (!this.shouldWriteExtraData()) {
            return;
        }

        try {
            const transaction = new TransactionBuilder(this.#database);
            const ids = new Set(Array.from(metadataIds, id => parseInt(id)).filter(id => !isNaN(id)));
            for (const metadataId of ids) {
                // Don't let one bad item prevent the rest from being updated.
                try {
                    const markers = this.getBaseTypeMarkers(metadataId);
                    for (const extraData of new MediaAnalysisWriter(metadataId, this.#database).getExtraData(markers)) {
                        transaction.addStatement(extraData.query, extraData.parameters);
                    }
                } catch (err) {
                    Log.error(err.message, `Markers were updated, but media part extra_data for item ${metadataId} could not be`);
                }
            }

            if (!transaction.empty()) {
                transaction.exec();
            }
        } catch (err) {
            Log.error(err.message, 'Markers were updated, but media part extra_data could not be');
        }
    }
    checkWriteExtraData(writeExtraData) {
        if (writeExtraData && (ExtraData.isLegacy || !(MediaAnalysisWriter.hasExpectedData(this.#database)))) {
            this.#writeExtraData = false;
            Log.error(ExtraData.isLegacy ?
                'Cannot enable writeExtraData with legacy extra_data format. Disabling.' :
                'Cannot enable writeExtraData, existing media part extra_data is not in the expected format. Disabling.');
            return false;
        }

        this.#writeExtraData = writeExtraData;
        return true;
    }

    /** Retrieve all movie and TV show libraries in the database.
     *
     * Fields returned: `id`, `name`.
     * @returns {LibrarySection[]} */
    getLibraries() {
        return this.#database.all('SELECT id, section_type AS type, name FROM library_sections WHERE section_type=1 OR section_type=2');
    }

    /**
     * Retrieve all movies in the given library section.
     * @param {number} sectionId
     * @returns {RawMovieData[]} */
    getMovies(sectionId) {
        const movieQuery = `
SELECT movies.id AS id,
        movies.title AS title,
        movies.title_sort AS title_sort,
        movies.original_title AS original_title,
        movies.year AS year,
        movies.edition_title AS edition,
        MAX(files.duration) AS duration
  FROM metadata_items movies
  INNER JOIN media_items files ON movies.id=files.metadata_item_id
  WHERE movies.metadata_type=1 AND movies.library_section_id=?
  GROUP BY movies.id;
        `;
        return this.#database.all(movieQuery, [sectionId]);
    }

    /**
     * Retrieve all shows in the given library section.
     *
     * Fields returned: `id`, `title`, `title_sort`, `original_title`, `season_count`, `episode_count`.
     * Requires the caller to validate that the given section id is a TV show library.
     * @param {number} sectionId
     * @returns {RawShowData[]} */
    getShows(sectionId) {
        // Create an inner table that contains all unique seasons across all shows, with episodes per season attached,
        // and join that to a show query to roll up the show, the number of seasons, and the number of episodes all in a single row
        const query = `
SELECT
    shows.id,
    shows.title,
    shows.title_sort,
    shows.original_title,
    COUNT(shows.id) AS season_count,
    SUM(seasons.episode_count) AS episode_count
FROM metadata_items shows
    INNER JOIN (
        SELECT seasons.id, seasons.parent_id AS show_id, COUNT(episodes.id) AS episode_count FROM metadata_items seasons
        INNER JOIN metadata_items episodes ON episodes.parent_id=seasons.id
        WHERE seasons.library_section_id=? AND seasons.metadata_type=3
        GROUP BY seasons.id
    ) seasons
WHERE shows.metadata_type=2 AND shows.id=seasons.show_id
GROUP BY shows.id;`;

        return this.#database.all(query, [sectionId]);
    }

    /**
     * Retrieve all seasons in the given show.
     *
     * Fields returned: `id`, `title`, `index`, `episode_count`.
     * @param {number} showMetadataId
     * @returns {RawSeasonData[]} */
    getSeasons(showMetadataId) {
        const query = `
SELECT
    seasons.id,
    seasons.title,
    seasons.\`index\`,
    COUNT(episodes.id) AS episode_count
FROM metadata_items seasons
    INNER JOIN metadata_items episodes ON episodes.parent_id=seasons.id
WHERE seasons.parent_id=? AND seasons.metadata_type=3
GROUP BY seasons.id
ORDER BY seasons.\`index\` ASC;`;

        return this.#database.all(query, [showMetadataId]);
    }

    /**
     * Retrieve all episodes in the given season.
     *
     * Fields returned: `title`, `index`, `id`, `season`, `season_index`, `show`, `duration`, `parts`.
     * @param {number} seasonMetadataId
     * @returns {RawEpisodeData[]} */
    getEpisodes(seasonMetadataId) {
        return this.#getEpisodesCore(seasonMetadataId, `p.id`);
    }

    /**
     * Retrieve all episodes in the show associated with the given show, season, or episode id, along with their marker information.
     * @param {number} metadataId */
    getAllEpisodes(metadataId) {
        const typeInfo = this.#mediaTypeFromId(metadataId);
        let showId = metadataId;
        switch (typeInfo.metadata_type) {
            case MetadataType.Show:
                break;
            case MetadataType.Season:
                showId = this.#database.get(`SELECT parent_id FROM metadata_items WHERE id=?;`, [metadataId]).parent_id;
                break;
            case MetadataType.Episode:
                showId = (this.#database.get(
                    `SELECT p.parent_id AS show_id FROM metadata_items p
                     INNER JOIN metadata_items e on e.parent_id=p.id WHERE e.id=?;`, [metadataId])).show_id;
                break;
            default:
                throw new ServerError(`Item ${metadataId} is not an episode, season, or series`, 400);
        }

        const episodes = this.getEpisodesAuto(showId);
        const markerInfo = this.getMarkersAuto(showId);
        const markerMap = {};
        for (const marker of markerInfo.markers) {
            (markerMap[marker.parent_id] ??= []).push(marker);
        }

        const result = [];
        for (const episode of episodes) {
            const serialized = new EpisodeAndMarkerData(episode, markerMap[episode.id] ?? []);
            result.push(serialized);
        }

        return result;
    }

    /**
     * Return all episodes for the given show, season, or episode id.
     * @param {number} metadataId
     * @returns {RawEpisodeData[]} */
    getEpisodesAuto(metadataId) {
        const typeInfo = this.#mediaTypeFromId(metadataId);
        let where = '';
        switch (typeInfo.metadata_type) {
            case MetadataType.Show   : where = `g.id`; break;
            case MetadataType.Season : where = `p.id`; break;
            case MetadataType.Episode: where = `e.id`; break;
            default:
                throw new ServerError(`Item ${metadataId} is not an episode, season, or series`, 400);
        }

        return this.#getEpisodesCore(metadataId, where);
    }

    #getEpisodesCore(metadataId, whereClause) {
        // Multiple joins to grab the season name, show name, and episode duration (MAX so that we capture
        // the longest available episode, as Plex seems fine with ends beyond the media's length).
        const query = `
SELECT
    e.title AS title,
    e.\`index\` AS \`index\`,
    e.id AS id,
    p.title AS season,
    p.\`index\` AS season_index,
    g.title AS show,
    MAX(m.duration) AS duration,
    COUNT(e.id) AS parts
FROM metadata_items e
    INNER JOIN metadata_items p ON e.parent_id=p.id
    INNER JOIN metadata_items g ON p.parent_id=g.id
    INNER JOIN media_items m ON e.id=m.metadata_item_id
WHERE ${whereClause}=? AND e.metadata_type=4
GROUP BY e.id
ORDER BY e.\`index\` ASC;`;

        return this.#database.all(query, [metadataId]);
    }

    /**
     * Retrieve episode info for each of the episode ids in `episodeMetadataIds`
     * @param {number[]} episodeMetadataIds
     * @param {number} metadataId The parent id for all episodes
     * @returns {RawEpisodeData[]} */
    getEpisodesFromList(episodeMetadataIds) {
        if (episodeMetadataIds.length === 0) {
            Log.warn('Why are we calling getEpisodesFromList with an empty list?');
            return [];
        }

        const validIds = episodeMetadataIds.filter(id => !isNaN(id));
        if (validIds.length !== episodeMetadataIds.length) {
            const invalidCount = episodeMetadataIds.length - validIds.length;
            const invalidIds = episodeMetadataIds.filter(isNaN);
            Log.warn(`getEpisodesFromList: ${invalidCount} invalid episode ids found (${invalidIds.join(', ')}), skipping them`);
        }

        const query = `
    SELECT
        e.title AS title,
        e.\`index\` AS \`index\`,
        e.id AS id,
        p.title AS season,
        p.\`index\` AS season_index,
        g.title AS show,
        MAX(m.duration) AS duration,
        COUNT(e.id) AS parts
    FROM metadata_items e
        INNER JOIN metadata_items p ON e.parent_id=p.id
        INNER JOIN metadata_items g ON p.parent_id=g.id
        INNER JOIN media_items m ON e.id=m.metadata_item_id
    WHERE e.id IN (${validIds.join(',')})
    GROUP BY e.id
    ORDER BY e.\`index\` ASC;`;

        return this.#database.all(query);
    }

    /**
     * Retrieve movie info for each of the movie ids in `movieMetadataIds`
     * @param {number[]} movieMetadataIds
     * @returns {RawMovieData[]} */
    getMoviesFromList(movieMetadataIds) {

        const query = `
    SELECT movies.id AS id,
        movies.title AS title,
        movies.title_sort AS title_sort,
        movies.original_title AS original_title,
        movies.year AS year,
        movies.edition_title AS edition,
        MAX(files.duration) AS duration
    FROM metadata_items movies
    INNER JOIN media_items files ON movies.id=files.metadata_item_id
    WHERE movies.id IN (${movieMetadataIds.join(',')})
    GROUP BY movies.id
    ORDER BY movies.title_sort ASC;`;
        return this.#database.all(query);
    }

    /**
     * Retrieve episode info for an episode with the given guid in the given section, if any.
     * @param {string} guid
     * @param {number} sectionId
     * @returns {{ id: number, season_id: number, show_id: number }} */
    getEpisodeFromGuid(guid, sectionId) {
        const query = `
    SELECT
        e.id AS id,
        p.id AS season_id,
        p.parent_id AS show_id
    FROM metadata_items e
        INNER JOIN metadata_items p on e.parent_id=p.id
    WHERE e.guid=? AND e.library_section_id=?;`;
        return this.#database.get(query, [guid, sectionId]);
    }

    /**
     * Retrieve the movie id for a movie with the given guid in the given section, if any.
     * @param {string} guid
     * @param {number} sectionId
     * @returns {{ id: number, season_id: -1, show_id: -1 }} */
    getMovieFromGuid(guid, sectionId) {
        const query = `SELECT movie.id AS id FROM metadata_items movie WHERE movie.guid=? AND movie.library_section_id=?;`;
        const movie = this.#database.get(query, [guid, sectionId]);
        return movie ? { id : movie.id, season_id : -1, show_id : -1 } : movie;
    }

    /**
     * Return the subset of the given metadata ids that exist in the given section.
     * @param {number[]} metadataIds
     * @param {number} sectionId
     * @returns {Set<number>} */
    itemsInSection(metadataIds, sectionId) {
        const query = `SELECT id FROM metadata_items WHERE id IN (${metadataIds.join(',')}) AND library_section_id=?;`;
        return new Set(this.#database.all(query, [sectionId]).map(item => item.id));
    }

    /**
     * Retrieve guids for all "base" items in a given section (i.e. movies or episodes)
     * @param {number} sectionId
     * @returns {{ [metadataId: number]: string }} */
    baseGuidsForSection(sectionId) {
        let sectionType = (this.#database.get(`SELECT section_type FROM library_sections WHERE id=?`, [sectionId])).section_type;
        switch (sectionType) {
            case MetadataType.Movie:
                break;
            case MetadataType.Show:
                sectionType = MetadataType.Episode;
                break;
            default:
                throw new ServerError(`baseGuidsForSection: Unexpected library type ${sectionType}`, 500);
        }

        const query = `SELECT id, guid FROM metadata_items WHERE library_section_id=? AND metadata_type=?;`;
        const items = this.#database.all(query, [sectionId, sectionType]);
        const dict = {};
        for (const item of items) {
            dict[item.id] = item.guid;
        }

        return dict;
    }

    /**
     * Does some post-processing on the given marker data to extract relevant fields.
     * @param {RawMarkerData[]|RawMarkerData} markerData */
    #postProcessExtendedMarkerFields(markerData) {
        const markerArray = markerData ? (markerData instanceof Array) ? markerData : [markerData] : [];
        for (const marker of markerArray) {
            // Commercials don't have extra_data, and are never final.
            marker.final = marker.extra_data?.includes('final=1') ? 1 : 0;

            // TODO: With newly added/edited markers, our cache is not yet updated,
            // so there's a brief period where these values are incorrect, and we rely
            // on the MarkerBackupManager to modify them as soon as the real values
            // are known. Something should probably be done here instead so we aren't
            // returning data that we know is incorrect.
            marker.user_created = MarkerEditCache.getUserCreated(marker.id);
            marker.modified_date = MarkerEditCache.getModifiedAt(marker.id);
            delete marker.extra_data;
        }

        return markerArray;
    }

    /**
     * Retrieve all markers for the given mediaIds, which should all be either episodes
     * or movies (and not mixed).
     * @param {number[]} metadataIds
     * @returns {RawMarkerData[]}*/
    getMarkersForItems(metadataIds) {
        const metadataType = this.#validateSameMetadataTypes(metadataIds);
        if (metadataType === MetadataType.Invalid) {
            throw new ServerError(`getMarkersForItems can only accept metadata ids that are the same metadata_type`, 400);
        }

        switch (metadataType) {
            case MetadataType.Movie:
                return this.#getMarkersForEpisodesOrMovies(metadataIds, this.#extendedMovieMarkerFields);
            case MetadataType.Episode:
                return this.#getMarkersForEpisodesOrMovies(metadataIds, this.#extendedEpisodeMarkerFields);
            default:
            {
                const typeString = Object.keys(MetadataType).find(k => MetadataType[k] === metadataType);
                throw new ServerError(`getMarkersForItems only expects movie or episode ids, found ${typeString}.`, 400);
            }
        }
    }

    /**
     * Retrieve episodes or movies for the given media ids.
     * @param {number[]} mediaIds
     * @param {string} extendedFields */
    #getMarkersForEpisodesOrMovies(mediaIds, extendedFields) {
        const validIds = mediaIds.filter(id => !isNaN(id));
        if (validIds.length !== mediaIds.length) {
            const invalidCount = mediaIds.length - validIds.length;
            const invalidIds = mediaIds.filter(isNaN);
            Log.warn(`getMarkersForEpisodesOrMovies: ${invalidCount} invalid media ids found (${invalidIds.join(', ')}), skipping them`);
        }

        const query = `
            SELECT ${extendedFields}
            WHERE taggings.tag_id=? AND metadata_item_id IN (${validIds.join(',')}) AND ${RealMarkerClause}
            ORDER BY taggings.time_offset ASC;`;

        return this.#postProcessExtendedMarkerFields(this.#database.all(query, [this.#markerTagId]));
    }

    /**
     * Retrieve all markers for the given section.
     * @param {number} sectionId
     * @param {number} mediaType
     * @returns {RawMarkerData[]} */
    #getMarkersForSection(sectionId, mediaType) {
        const fields = this.#extendedFieldsFromMediaType(mediaType);
        const markerQuery =
            `SELECT ${fields} WHERE taggings.tag_id=$tagId AND section_id=$sectionId AND ${RealMarkerClause}
             ORDER BY taggings.time_offset ASC;`;
        const parameters = {
            tagId : this.#markerTagId,
            sectionId : sectionId,
        };

        return this.#database.all(markerQuery, parameters);
    }

    /**
     * Retrieve all markers for a single episode.
     * @param {number} metadataId
     * @param {number} [baseType] */
    getBaseTypeMarkers(metadataId, baseType=undefined) {
        if (!baseType) {
            baseType = this.#mediaTypeFromId(metadataId).metadata_type;
        }

        if (MetadataBaseTypes.indexOf(baseType) === -1) {
            throw new ServerError(`Attempting to get markers for a base type that isn't actually a base type (${baseType})`, 400);
        }

        return this.#getMarkersForMetadataItem(metadataId, `taggings.metadata_item_id`, this.#extendedFieldsFromMediaType(baseType));
    }

    /**
     * Retrieve all markers for a single season.
     * @param {number} seasonId */
    getSeasonMarkers(seasonId) {
        return this.#getMarkersForMetadataItem(seasonId, `seasons.id`, this.#extendedEpisodeMarkerFields);
    }

    /**
     * Retrieve all markers for a single show.
     * @param {number} showId */
    getShowMarkers(showId) {
        return this.#getMarkersForMetadataItem(showId, `seasons.parent_id`, this.#extendedEpisodeMarkerFields);
    }

    /**
     * Retrieve all markers tied to the given metadataId.
     * @param {number} metadataId
     * @returns {MarkersWithTypeInfo} */
    getMarkersAuto(metadataId) {
        const typeInfo = this.#mediaTypeFromId(metadataId);
        let where = '';
        switch (typeInfo.metadata_type) {
            case MetadataType.Movie  : where = `movies.id`; break;
            case MetadataType.Show   : where = `seasons.parent_id`; break;
            case MetadataType.Season : where = `seasons.id`; break;
            case MetadataType.Episode: where = `taggings.metadata_item_id`; break;
            default:
                throw new ServerError(`Item ${metadataId} is not an episode, season, or series`, 400);
        }

        const markers = this.#getMarkersForMetadataItem(metadataId, where, this.#extendedFieldsFromMediaType(typeInfo.metadata_type));
        return { markers, typeInfo };
    }

    /**
     * Retrieve the media type and section id for item with the given metadata id.
     * @param {number} metadataId
     * @returns {MetadataItemTypeInfo} */
    #mediaTypeFromId(metadataId) {
        const row = this.#database.get(
            'SELECT metadata_type, library_section_id AS section_id FROM metadata_items WHERE id=?;',
            [metadataId]);

        if (!row) {
            throw new ServerError(`Metadata item ${metadataId} not found in database.`, 400);
        }

        return row;
    }

    /**
     * Ensure that the list of metadata ids all point to the same media type.
     * @param {number[]} metadataIds
     * @returns {number} */
    #validateSameMetadataTypes(metadataIds) {
        if (metadataIds.length === 0) {
            return MetadataType.Invalid;
        }

        const invalidKeys = metadataIds.filter(isNaN);
        if (invalidKeys.length > 0) {
            Log.warn(`Invalid metadata id(s) found in validateSameMetadataTypes: ${invalidKeys.join(', ')}`);
            return MetadataType.Invalid;
        }

        const query = `SELECT metadata_type, library_section_id AS section_id FROM metadata_items
            WHERE id IN (${metadataIds.join(',')});`;

        /** @type {MetadataItemTypeInfo[]} */
        const items = this.#database.all(query);
        if (items.length !== metadataIds.length) {
            Log.warn(`validateSameMetadataTypes: ${metadataIds.length - items.length} metadata ids do not exist in the database.`);
            return MetadataType.Invalid;
        }

        const metadataType = items[0].metadata_type;
        for (const item of items) {
            if (item.metadata_type !== metadataType) {
                Log.warn(`validateSameMetadataTypes: Metadata ids have different metadata types.`);
                return MetadataType.Invalid;
            }
        }

        return metadataType;
    }

    /**
     * Retrieve the media type and section id for the item associated with the given marker.
     * @param {number} markerId
     * @returns {MetadataItemTypeInfo} */
    #mediaTypeFromMarkerId(markerId) {
        const row = this.#database.get(
            `SELECT metadata_type, library_section_id AS section_id
            FROM metadata_items
            INNER JOIN taggings ON taggings.metadata_item_id=metadata_items.id
            WHERE taggings.id=?`, [markerId]);
        if (!row) {
            throw new ServerError(`Marker ${markerId} not found in database.`, 400);
        }

        return row;
    }

    /**
     * Retrieve all markers tied to the given metadataId.
     * @param {number} metadataId
     * @param {string} whereClause The field to match against `metadataId`.
     * @param {string} extendedFields The SELECTed fields to retrieve.
     * @returns {RawMarkerData[]} */
    #getMarkersForMetadataItem(metadataId, whereClause, extendedFields) {
        return this.#postProcessExtendedMarkerFields(this.#database.all(
            `SELECT ${extendedFields}
            WHERE ${whereClause}=? AND taggings.tag_id=? AND ${RealMarkerClause}
            ORDER BY taggings.time_offset ASC;`,
            [metadataId, this.#markerTagId]));
    }

    /**
     * Retrieve a single marker with the given marker id.
     *
     * Fields returned: `id`, `metadata_item_id`, `index`, `start`, `end`, `modified_date`, `created_at`
     * @param {number} markerId
     * @returns {RawMarkerData} */
    getSingleMarker(markerId) {
        const markerFields = this.#extendedFieldsFromMediaType(this.#mediaTypeFromMarkerId(markerId).metadata_type);
        const marker = this.#postProcessExtendedMarkerFields(this.#database.get(
            `SELECT ${markerFields} WHERE taggings.id=? AND taggings.tag_id=?;`,
            [markerId, this.#markerTagId]));
        Log.assert(marker.length === 1, `getSingleMarker should return a single marker, found ${marker.length}`);
        return marker[0];
    }

    /**
     * Given a list of marker IDs, return a list of their full marker data.
     * @param {number[]} markerIds */
    getMarkersFromIds(markerIds) {
        if (markerIds.length < 1) {
            return [];
        }

        const markerFields = this.#extendedFieldsFromMediaType(this.#mediaTypeFromMarkerId(markerIds[0]).metadata_type);
        const query = `SELECT ${markerFields} WHERE taggings.id IN (${markerIds.join(',')}) AND taggings.tag_id=?;`;
        return this.#postProcessExtendedMarkerFields(this.#database.all(query, [this.#markerTagId]));
    }

    /**
     * Given a MetadataType, determine what fields to include when
     * querying for markers.
     * @param {number} mediaType
     * @returns {string} */
    #extendedFieldsFromMediaType(mediaType) {
        switch (mediaType) {
            case MetadataType.Movie:
                return this.#extendedMovieMarkerFields;
            case MetadataType.Show:
            case MetadataType.Season:
            case MetadataType.Episode:
                return this.#extendedEpisodeMarkerFields;
            default:
                throw new ServerError(`Unexpected media type ${mediaType}`, 400);
        }
    }

    /**
     * Add a marker to the database, taking care of reindexing if necessary.
     * @param {number} metadataId The metadata id of the item to add the marker to.
     * @param {number} startMs Start time, in milliseconds.
     * @param {number} endMs End time, in milliseconds.
     * @param {string} markerType The type of marker
     * @param {number} final Whether this marker should be marked final. Only applies to Credits
     * @returns {{ allMarkers: RawMarkerData[], newMarker: RawMarkerData}} */
    addMarker(metadataId, startMs, endMs, markerType, final) {
        // Ensure metadataId is a base type, it doesn't make sense to add one to any other media type
        const typeInfo = this.#mediaTypeFromId(metadataId);
        if (MetadataBaseTypes.indexOf(typeInfo.metadata_type) === -1) {
            throw new ServerError(`Attempting to add marker to a media item that's not a base type!`, 400);
        }

        const allMarkers = this.getBaseTypeMarkers(metadataId);
        const newIndex = this.#reindexForAdd(allMarkers, startMs, endMs, markerType);
        if (newIndex === -1) {
            throw new ServerError('Overlapping markers. The existing marker should be expanded to include this range instead.', 400);
        }

        if (final && newIndex !== allMarkers.length - 1) {
            throw new ServerError(`Attempting to make a new marker final, but it won't be the last marker of the episode.`, 400);
        }

        // Use a transaction to share common add statement with bulk operations
        const transaction = new TransactionBuilder(this.#database);
        this.#addMarkerStatement(
            transaction,
            metadataId,
            newIndex,
            startMs,
            endMs,
            markerType,
            final);

        transaction.exec();

        // Insert succeeded, update indexes of other markers if necessary
        this.reindex(metadataId);
        this.syncExtraData([metadataId]);

        const newMarker = this.#getNewMarker(metadataId, startMs, endMs, typeInfo.metadata_type);
        return { allMarkers, newMarker };
    }

    /**
     * Helper that adds an 'add marker' statement to the given transaction.
     * @param {TransactionBuilder} transaction
     * @param {number} episodeId The episode to add the marker to.
     * @param {number} newIndex New marker's index in the list of existing markers.
     * @param {number} startMs Start time of the new marker, in milliseconds.
     * @param {number} endMs End time of the new marker, in milliseconds.
     * @param {string} markerType The type of marker (intro/credits)
     * @param {number} final Whether this is the last credits marker that goes to the end of the episode
     * @param {number} [createdAt] What to set as the 'created at' time. Used by bulkRestore to restore original timestamps. */
    #addMarkerStatement(transaction, episodeId, newIndex, startMs, endMs, markerType, final, createdAt=undefined) {
        const validNumber = (n, name) => {
            if (!Number.isFinite(n)) {
                const realValue = n === undefined ? 'undefined' : n === null ? 'null' : n === '' ? '[Empty String]' : n;
                Log.error(`Not adding marker, expected a number for parameter ${name}, found "${realValue}"`);
                return false;
            }

            return true;
        };

        // The caller should have validated most of this already, but be extra sure we don't add invalid data
        if (!validNumber(episodeId, 'episodeId')
            || !validNumber(newIndex, 'newIndex')
            || !validNumber (startMs, 'startMs')
            || !validNumber(endMs, 'endMs')) {
            throw new ServerError(`Unable to add one or more markers, invalid parameters given`, 500);
        }

        if (Object.values(MarkerType).indexOf(markerType) === -1) {
            Log.error(`Not adding marker, unexpected type "${markerType}"`);
            throw new ServerError(`Unable to add one or more markers, invalid marker type given (${markerType})`, 500);
        }

        const addCurrentTimestamp = isNaN(createdAt);
        const createdAtReal = addCurrentTimestamp ? `(strftime('%s','now'))` : `$createdAt`;

        const addQuery =
            'INSERT INTO taggings ' +
                '(metadata_item_id, tag_id, `index`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data) ' +
            'VALUES ' +
                `($metadataId, $tagId, $index, $text, $startMs, $endMs, '', ${createdAtReal}, $extraData);`;

        /** @type {DbDictParameters} */
        const parameters = {
            metadataId : episodeId,
            tagId : this.#markerTagId,
            index : newIndex,
            text : markerType,
            startMs : startMs,
            endMs : endMs,
            extraData : ExtraData.get(markerType, final),
        };

        if (!addCurrentTimestamp) {
            parameters.createdAt = createdAt;
        }

        transaction.addStatement(addQuery, parameters);
    }

    /**
     * Restore multiple markers at once.
     * NOTE: This method is shared between purge restoration and marker import. If changes are made,
     *       make sure the data types line up.
     * @param {{ [episodeId: number] : MarkerAction[] }} actions Map of episode IDs to the list of markers to restore for that episode
     * @param {number} sectionId The section ID we're restoring markers for
     * @param {number} sectionType The type of section we're restoring for (i.e. TV or movie)
     * @param {number} resolveType How to resolve conflicts with existing markers.
     * @returns {BulkRestoreResult} */
    /* eslint-disable-next-line complexity */ // TODO: eslint is right, this is massive and should be broken up.
    bulkRestore(actions, sectionId, sectionType, resolveType) {
        /** @type {RawMarkerData[]} */
        let markerList;
        try {
            const keys = Object.keys(actions).map(eid => parseInt(eid));
            markerList = this.getMarkersForItems(keys, sectionId);
        } catch (err) {
            throw new ServerError(`Unable to retrieve existing markers to correlate marker restoration:\n\n${err.message}`, 500);
        }

        // One query + postprocessing is faster than a query for each episode
        /** @type {{ [parent_id: string|number] : TrimmedMarker[] }} */
        const existingMarkers = {};
        for (const marker of markerList) {
            Log.tmi(marker, 'Adding existing marker');
            (existingMarkers[marker.parent_id] ??= []).push(TrimmedMarker.fromRaw(marker));
        }

        let expectedInserts = 0;
        const identicalMarkers = [];
        let potentialRestores = 0;

        /** @type {Set<MarkerAction>} */
        const ignoredActions = new Set();
        /** @type {RawMarkerData[]} */
        const toDelete = [];
        /** @type {{[id: number]: ModifiedMarkerDetails}} */
        const toModify = {};
        const transaction = new TransactionBuilder(this.#database);
        for (const [baseItemId, allActions] of Object.entries(actions)) {
            // Every action ends up restored, identical to an existing marker, or ignored.
            potentialRestores += allActions.length;

            // Don't let a single bad marker prevent all other markers from being restored.
            const markerActions = allActions.filter(action => {
                const valid = Number.isFinite(action.start) && Number.isFinite(action.end);
                if (!valid) {
                    Log.warn(action, `Not restoring marker with invalid timestamps`);
                    ignoredActions.add(action);
                }

                return valid;
            });

            if (markerActions.length === 0) {
                continue;
            }

            markerActions.sort((a, b) => a.start - b.start);
            /** @type {MinimalMarkerAction} */
            let lastAction = { start : -2, end : -1, marker_type : 'intro', final : 0, modified_at : 0 };
            // Need a first loop to trim our actions based on overlap with ourselves
            for (const action of markerActions) {
                if (action.start <= lastAction.start ? action.end >= lastAction.start : action.start <= lastAction.end) {
                    // Regardless of how things overlap, we always ignore the current marker,
                    // for the reasons outlined below:
                    ignoredActions.add(action);
                    switch (resolveType) {
                        case MarkerConflictResolution.Ignore:
                            // Making the first marker take precedence gives us a better chance to
                            // restore the most markers possible.
                            // "|A  [B  A| {C  B]  C}" will become "|A  A| {C  C}" and not "{C  C}"
                            break;
                        case MarkerConflictResolution.Merge:
                            // Just extend the last marker, making it the new "tracker" in the backup database.
                            // Credits/final takes precedence over intro/non-final
                            lastAction.start = Math.min(lastAction.start, action.start);
                            lastAction.end = Math.max(lastAction.end, action.end);
                            lastAction.marker_type =
                                action.marker_type === MarkerType.Credits ? MarkerType.Credits : lastAction.marker_type;
                            lastAction.final ||= action.final;
                            lastAction.modified_at = Math.max(lastAction.modified_at, action.modified_at) || null;
                            break;
                        case MarkerConflictResolution.Overwrite:
                            // Similar to Ignore.
                            break;
                        default:
                            break;
                    }

                    // The ignored action shouldn't become the marker we compare against, otherwise
                    // "|A  [B  A| {C  B]  C}" would also drop C, even though it doesn't overlap with A.
                    continue;
                }

                lastAction = action;
            }

            existingMarkers[baseItemId] ??= [];
            if (resolveType === MarkerConflictResolution.Merge) {
                // If existing markers overlap each other, merging an action can also change existing markers that the action
                // itself doesn't overlap. Save identical actions for last, so we know whether the marker they match still exists.
                const isIdentical = a => existingMarkers[baseItemId].some(m => a.start === m.start && a.end === m.end);
                markerActions.sort((a, b) => isIdentical(a) - isIdentical(b));
            }

            // Second loop for overlap with existing markers.
            for (const action of markerActions) {
                if (ignoredActions.has(action)) {
                    continue; // We're already ignoring this one.
                }

                /** @type {(m: TrimmedMarker) => boolean} */
                const getOverlapping = m => action.start <= m.start ? action.end >= m.start : action.start <= m.end;

                // Now check for overlap with existing markers.
                const overlappingMarkers = existingMarkers[baseItemId].filter(getOverlapping);

                // If the marker already exists, ignore it no matter the resolution strategy. This must be checked
                // before looking at any other overlapping markers, otherwise an existing marker that overlaps the
                // identical one (which Plex itself can create) would be deleted/merged despite nothing being restored.
                const identicalMarker = overlappingMarkers.find(m => action.start === m.start && action.end === m.end);
                if (identicalMarker) {
                    if (identicalMarkers.length === 10) {
                        Log.verbose('Too many identical markers, moving reporting to TMI');
                    }

                    if (identicalMarkers.length >= 10) {
                        Log.tmi(action, `Ignoring marker that is identical to an existing marker`);
                    } else {
                        Log.verbose(action, `Ignoring marker that is identical to an existing marker`);
                    }

                    // Add to identicalMarkers, but not to ignoredActions. The idea being that for
                    // identicalMarkers we pretend that we restored it with the existing marker, but
                    // we pretend like we explicitly ignored actions in ignoredActions.
                    identicalMarkers.push(identicalMarker.getRaw());
                    continue;
                }

                if (resolveType === MarkerConflictResolution.Merge && overlappingMarkers.length > 0) {
                    this.#mergeIntoExisting(action, existingMarkers[baseItemId], toModify, toDelete);
                    ignoredActions.add(action);
                    continue;
                }

                for (const overlappingMarker of overlappingMarkers) {
                    switch (resolveType) {
                        case MarkerConflictResolution.Ignore:
                            ignoredActions.add(action);
                            continue;
                        case MarkerConflictResolution.Overwrite:
                        {
                            // Delete. However, potentially change the action type if the overlapping marker is a
                            // credits marker, since it's very likely that we're overwriting an automatically created
                            // credits marker with a manually added intro marker that was added before credits were supported.
                            // However, don't override "final", since that might have been a manual operation to prevent the
                            // marker from triggering the PostPlay screen.
                            action.marker_type = overlappingMarker.marker_type === MarkerType.Credits ?
                                MarkerType.Credits :
                                action.marker_type;

                            toDelete.push(overlappingMarker.getRaw());
                            const existingIndex = existingMarkers[baseItemId].indexOf(overlappingMarker);
                            if (~existingIndex) {
                                existingMarkers[baseItemId].splice(existingIndex, 1 /*deleteCount*/);
                            } else {
                                Log.warn(`How did we process a marker that's not in the existingMarkers map?`);
                            }
                            break;
                        }
                        default:
                            break;
                    }
                }

                if (ignoredActions.has(action)) {
                    continue;
                }

                // If we're here, we've passed all checks and want to restore the action.
                Log.tmi(action, 'Adding marker to restore');
                existingMarkers[baseItemId].push(TrimmedMarker.fromBackup(action));
            }

            // TODO: indexRemove: just +1 to existing length
            existingMarkers[baseItemId].sort((a, b) => a.start - b.start).forEach((marker, index) => {
                marker.newIndex = index;
            });

            for (const marker of Object.values(existingMarkers[baseItemId])) {
                if (marker.existing()) {
                    continue;
                }

                ++expectedInserts;
                this.#addMarkerStatement(transaction,
                    parseInt(baseItemId),
                    marker.newIndex,
                    marker.start,
                    marker.end,
                    marker.marker_type,
                    marker.final,
                    marker.created_at);
            }

            // Adjust marker index if necessary.
            for (const marker of Object.values(existingMarkers[baseItemId])) {
                if (marker.index !== marker.newIndex && marker.existing()) {
                    Log.tmi(`Found marker to reindex (was ${marker.index}, now ${marker.newIndex})`);
                    transaction.addStatement('UPDATE taggings SET `index`=? WHERE id=?;', [marker.newIndex, marker.id]);
                }
            }
        }

        if (identicalMarkers.length > 10 && Log.getLevel() >= ConsoleLog.Level.Verbose) {
            Log.verbose(`Found ${identicalMarkers.length - 10} additional identical markers that are being ignored.`);
        }

        for (const marker of toDelete) {
            transaction.addStatement('DELETE FROM taggings WHERE id=?;', [marker.id]);
        }

        for (const markerInfo of Object.values(toModify)) {
            const newData = markerInfo.newData;
            // Index is taken care of further down below.
            transaction.addStatement(
                'UPDATE taggings SET text=?, time_offset=?, end_time_offset=?, extra_data=? WHERE id=?',
                [newData.newType,
                    newData.newStart,
                    newData.newEnd,
                    ExtraData.get(newData.newType, newData.newFinal),
                    markerInfo.marker.id]
            );
        }

        if (expectedInserts === 0) {
            Log.assert(
                ignoredActions.size > 0,
                `bulkRestore: no inserts expected, but we aren't blocking any actions.`);
            if (toDelete.length === 0 && Object.keys(toModify).length === 0) {
                // This is only expected if every marker we tried to restore already exists. In that case just
                // immediately return without any new markers, since we didn't add any.
                const isExpected = identicalMarkers.length + ignoredActions.size === potentialRestores;
                Log.assert(isExpected, `bulkRestore: identicalMarkers == potentialRestores`);
                Log.warn(`bulkRestore: no markers to restore, did they all match against an existing marker?`);
                return {
                    newMarkers : [],
                    identicalMarkers : identicalMarkers,
                    deletedMarkers : [],
                    modifiedMarkers : [],
                    ignoredActions : Array.from(ignoredActions)
                };
            }
        }

        Log.tmi('Built full restore query:\n' + transaction.toString());

        try {
            transaction.exec();
        } catch (err) {
            throw ServerError.FromDbError(err);
        }

        Log.verbose('Successfully restored markers to Plex database');

        const changedItems = new Set([...toDelete, ...Object.values(toModify).map(m => m.marker)].map(m => m.parent_id));
        for (const [baseItemId, markers] of Object.entries(existingMarkers)) {
            if (markers.some(marker => !marker.existing())) {
                changedItems.add(baseItemId);
            }
        }

        this.syncExtraData(changedItems);

        // All markers were added successfully. Now query them all to return back to the backup manager
        // so it can update caches accordingly.
        // If this throws, the server really should restart. We added the markers successfully,
        // but we can't update our caches since we couldn't retrieve them.
        const newMarkers = this.#newMarkersAfterBulkInsert(existingMarkers, sectionId, sectionType);

        if (newMarkers.length !== expectedInserts) {
            Log.warn(`Expected to find ${expectedInserts} new markers, found ${newMarkers.length} instead.`);
        }

        return {
            newMarkers : this.#postProcessExtendedMarkerFields(newMarkers),
            identicalMarkers : identicalMarkers,
            deletedMarkers : toDelete,
            modifiedMarkers : Object.values(toModify),
            ignoredActions  : Array.from(ignoredActions)
        };
    }

    /**
     * Merge the given action and all existing markers that overlap it into a single existing marker.
     * The existing markers might have already been changed by a previous merge.
     * @param {MarkerAction} action An action that overlaps at least one of the given markers.
     * @param {TrimmedMarker[]} markers All markers for the action's base item. Updated in-place.
     * @param {{[id: number]: ModifiedMarkerDetails}} toModify Map of markers to modify. Updated in-place.
     * @param {RawMarkerData[]} toDelete List of markers to delete. Updated in-place. */
    #mergeIntoExisting(action, markers, toModify, toDelete) {
        const range = { start : action.start, end : action.end };
        /** @type {(m: TrimmedMarker) => boolean} */
        const getOverlapping = m => range.start <= m.start ? range.end >= m.start : range.start <= m.end;

        /** @type {TrimmedMarker[]} */
        let overlapping = [];
        let overlapCount;
        do {
            // Extending the range might result in it overlapping additional markers, so try again until nothing changes.
            overlapCount = overlapping.length;
            overlapping = markers.filter(getOverlapping);
            range.start = Math.min(range.start, ...overlapping.map(m => m.start));
            range.end = Math.max(range.end, ...overlapping.map(m => m.end));
        } while (overlapping.length !== overlapCount);

        // Keep the first marker, and delete the rest.
        const [merged, ...absorbed] = overlapping.sort((a, b) => a.start - b.start);
        for (const marker of absorbed) {
            toDelete.push(marker.getRaw());
            delete toModify[marker.id];
            markers.splice(markers.indexOf(marker), 1 /*deleteCount*/);
        }

        // Credits/final takes precedence over intro/non-final. Only credits can be final.
        const credits = [action, ...overlapping].filter(m => m.marker_type === MarkerType.Credits);
        merged.start = range.start;
        merged.end = range.end;
        merged.marker_type = credits.length > 0 ? MarkerType.Credits : merged.marker_type;
        merged.final = credits.some(m => m.final) ? 1 : 0;
        merged.modified_date = Math.max(
            action.modified_at || action.recorded_at || 0,
            ...overlapping.map(m => m.modified_date || 0))
            || null;

        toModify[merged.id] = {
            marker : merged.getRaw(),
            newData : {
                newStart    : merged.start,
                newEnd      : merged.end,
                newType     : merged.marker_type,
                newFinal    : merged.final,
                newModified : merged.modified_date,
            }
        };
    }

    /**
     * @param {{ [parent_id: string|number] : TrimmedMarker[] }} existingMarkers
     * @param {number} sectionId
     * @param {number} sectionType
     * @returns {RawMarkerData[]} */
    #newMarkersAfterBulkInsert(existingMarkers, sectionId, sectionType) {
        const toQuery = Object.values(existingMarkers);
        if (toQuery.length > 150) {
            // If we have more than 150 markers, get all section markers and then filter,
            // since we don't want want to hit SQLite's condition limit, and it's faster than
            // running hundreds of individual queries.
            const allMarkers = this.#getMarkersForSection(sectionId, sectionType);
            const filtered = [];
            /** @type {{[parentId: number]: {[start: number]: Set<number>}}} */
            const filterSet = {};
            let existingCount = 0;
            let newCount = 0;
            for (const markerArr of toQuery) {
                for (const trimmedMarker of markerArr) {
                    if (trimmedMarker.existing()) {
                        ++existingCount;
                        continue;
                    }

                    filterSet[trimmedMarker.parent_id] ??= {};
                    filterSet[trimmedMarker.parent_id][trimmedMarker.start] ??= new Set();
                    filterSet[trimmedMarker.parent_id][trimmedMarker.start].add(trimmedMarker.end);
                    ++newCount;
                }
            }

            Log.info(`Expecting ${newCount} new markers against ${existingCount} existing.`);
            for (const marker of allMarkers) {
                if (filterSet[marker.parent_id] && filterSet[marker.parent_id][marker.start]?.has(marker.end)) {
                    filtered.push(marker);
                }
            }

            return filtered;
        }

        const params = [this.#markerTagId];
        let query = `SELECT ${this.#extendedFieldsFromMediaType(sectionType)} WHERE taggings.tag_id=? AND (`;
        for (const newMarkers of Object.values(existingMarkers)) {
            for (const newMarker of newMarkers) {
                if (newMarker.existing()) {
                    continue;
                }

                query += '(taggings.metadata_item_id=? AND taggings.time_offset=? AND taggings.end_time_offset=?) OR ';
                params.push(newMarker.parent_id, newMarker.start, newMarker.end);
            }
        }

        query = query.substring(0, query.length - 4) + ')';
        return params.length === 1 ? [] : this.#database.all(query, params);
    }

    /**
     * Finds the new indexes for the given markers, given the start and end time of the
     * new marker to be inserted. New indexes are stored in the marker's `newIndex` field,
     * and the index for the new marker is returned directly. If overlapping markers are
     * not allowed, -1 is returned if overlap is detected.
     *
     * TODO: indexRemove: With the introduction of credits, it's apparent that the index
     * itself doesn't matter, it just needs to be 0 to N, making this step unnecessary.
     * Is it worth ripping out?
     * @param {RawMarkerData[]} markers
     * @param {number} newStart The start time of the new marker, in milliseconds.
     * @param {number} newEnd The end time of the new marker, in milliseconds.
     * @returns {number} The new marker index, or -1 if the reindex results in overlap. */
    #reindexForAdd(markers, newStart, newEnd, markerType) {
        const pseudoData = { start : newStart, end : newEnd, marker_type : markerType };
        markers.push(pseudoData);
        markers.sort((a, b) => a.start - b.start).forEach((marker, index) => {
            marker.newIndex = index;
        });

        pseudoData.index = pseudoData.newIndex;
        const newIndex = pseudoData.newIndex;
        const startOverlap = newIndex !== 0 && markers[newIndex - 1].end >= pseudoData.start;
        const endOverlap = newIndex !== markers.length - 1 && markers[newIndex + 1].start <= pseudoData.end;
        return (startOverlap || endOverlap) ? -1 : newIndex;
    }

    /**
     * Updates the start/end/update time of the marker with the given id.
     * @param {number} markerId
     * @param {number} index The marker's new index in the marker table.
     * @param {number} startMs The new start time, in milliseconds.
     * @param {number} endMs The new end time, in milliseconds.
     * @param {string} markerType The type of marker (intro/credits)
     * @param {number} final Whether this Credits marker goes to the end of the media item.
     * @returns {void} */
    editMarker(markerId, index, startMs, endMs, markerType, final) {
        this.#database.run(
            'UPDATE taggings SET `index`=?, text=?, time_offset=?, end_time_offset=?, extra_data=? WHERE id=?;',
            [index, markerType, startMs, endMs, ExtraData.get(markerType, final), markerId]);
        this.syncExtraData(this.#parentIdsFromMarkerIds([markerId]));
    }

    /**
     * Delete the given marker from the database.
     * @param {number} markerId
     * @returns {void} */
    deleteMarker(markerId) {
        const parentIds = this.#parentIdsFromMarkerIds([markerId]);
        this.#database.run('DELETE FROM taggings WHERE id=?;', [markerId]);
        this.syncExtraData(parentIds);
    }

    /**
     * Retrieve a marker that was just added to the database.
     *
     * Fields returned: `id`, `metadata_item_id`, `index`, `start`, `end`, `modified_date`, `created_at`
     * @param {number} metadataId The metadata id of the item the marker belongs to.
     * @param {number} startMs The start time of the new marker.
     * @param {number} endMs The end time of the new marker.
     * @param {number} baseType The type of item this marker is attached to (movie/episode)
     * @returns {RawMarkerData} */
    #getNewMarker(metadataId, startMs, endMs, baseType) {
        const fields = this.#extendedFieldsFromMediaType(baseType);
        const marker = this.#postProcessExtendedMarkerFields(this.#database.get(
            `SELECT ${fields} WHERE metadata_item_id=? AND tag_id=? AND taggings.time_offset=? AND taggings.end_time_offset=?;`,
            [metadataId, this.#markerTagId, startMs, endMs]));
        if (marker.length !== 1) {
            Log.warn(`Expected a single marker in #getNewMarker, found ${marker.length}`);
        }

        return marker[0];
    }

    /**
     * Retrieve all base items (episodes/movies) and their markers (if any) in the given section.
     *
     * Fields returned: `parent_id`, `tag_id`
     * @param {number} sectionId
     * @returns {{parent_id: number, tag_id: number, marker_type: string}[]} */
    markerStatsForSection(sectionId) {
        const baseType = this.#baseItemTypeFromSection(sectionId);
        // Note that the query below that grabs _all_ tags for an item and discarding
        // those that aren't markers is faster than doing an outer join on a
        // temporary taggings table that only includes markers
        const query = `
        SELECT b.id AS parent_id, m.tag_id AS tag_id, m.text AS marker_type FROM metadata_items b
            LEFT JOIN taggings m ON b.id=m.metadata_item_id
        WHERE b.library_section_id=? AND b.metadata_type=?
        ORDER BY b.id ASC;`;

        return this.#database.all(query, [sectionId, baseType]);
    }

    /**
     * Retrieve the base item type for a given section, i.e. the media type
     * that can actually have markers associated with it.
     * @param {number} sectionId
     * @returns {number} */
    #baseItemTypeFromSection(sectionId) {
        const sectionType = (this.#database.get(`SELECT section_type FROM library_sections WHERE id=?`, [sectionId])).section_type;
        switch (sectionType) {
            case MetadataType.Movie:
                return sectionType;
            case MetadataType.Show:
                return MetadataType.Episode;
            default:
                throw new ServerError(`baseGuidsForSection: Unexpected library type ${sectionType}`, 500);
        }
    }

    /**
     * Return the ids and UUIDs for all sections in the database.
     * @returns {{ id: number, uuid: string, section_type: number }[]} */
    sectionUuids() {
        return this.#database.all('SELECT id, uuid, section_type FROM library_sections;');
    }

    /**
     * Shift the given markers by the given offset
     * @param {{[episodeId: number]: RawMarkerData[]}} markers The markers to shift
     * @param {RawEpisodeData[]} episodeData
     * @param {number} startShift The time to shift marker starts by, in milliseconds
     * @param {number} endShift The time to shift marker ends by, in milliseconds */
    shiftMarkers(markers, episodeData, startShift, endShift) {
        const episodeIds = Object.keys(markers).map(eid => parseInt(eid));
        /** @type {{ [episodeId: number|string]: number }} */
        const limits = {};
        for (const episode of episodeData) {
            limits[episode.id] = episode.duration;
        }

        const transaction = new TransactionBuilder(this.#database);
        let expectedShifts = 0;
        for (const episodeMarkers of Object.values(markers)) {
            for (const marker of episodeMarkers) {
                ++expectedShifts;
                const maxDuration = limits[marker.parent_id];
                if (!maxDuration) {
                    throw new ServerError(`Unable to find max episode duration, ` +
                        `the episode id ${marker.parent_id} doesn't appear to be valid.`, 400);
                }

                const newStart = Math.max(0, Math.min(marker.start + startShift, maxDuration));
                const newEnd = Math.max(0, Math.min(marker.end + endShift, maxDuration));
                if (newStart === newEnd) {
                    // Shifted entirely outside of the episode? We should have already checked for that.
                    throw new ServerError(`Attempting to shift marker (${marker.start}-${marker.end}) by ${startShift}${endShift} ` +
                        `puts it outside the bounds of the episode (0-${maxDuration})!`, 400);
                }

                transaction.addStatement(
                    'UPDATE taggings SET time_offset=?, end_time_offset=? WHERE id=?',
                    [newStart, newEnd, marker.id]
                );
            }
        }

        transaction.exec();
        this.syncExtraData(episodeIds);
        const newMarkers = this.getMarkersForItems(episodeIds);
        // No ignored markers, no need to prune
        if (newMarkers.length === expectedShifts) {
            return newMarkers;
        }

        const pruned = [];
        for (const marker of newMarkers) {
            if (markers[marker.parent_id] && markers[marker.parent_id].find(x => x.id === marker.id)) {
                pruned.push(marker);
            }
        }

        return pruned;
    }

    /**
     * Ensure the indexes for the markers under the given show/season/episode metadataId are in order.
     * TODO: removeIndex: find callers, do we ever actually need a full reindex? Delete is the only scenario,
     *       and in that case we can get away with "index -= N"
     * @param {number} metadataId */
    reindex(metadataId) {
        const markerInfo = this.getMarkersAuto(metadataId);
        /** @type {{[episodeId: number]: RawMarkerData[]}} */
        const episodeMap = {};
        for (const marker of markerInfo.markers) {
            (episodeMap[marker.parent_id] ??= []).push(marker);
        }

        const transaction = new TransactionBuilder(this.#database);
        for (const markerGroup of Object.values(episodeMap)) {
            this.#addReindexStatements(transaction, markerGroup);
        }

        if (!transaction.empty()) {
            Log.verbose(`reindex: Reindexing ${transaction.statementCount()} markers.`);
            transaction.exec();
        }

        return markerInfo;
    }

    /**
     * Sort the given markers of a single item by start time, setting each marker's `newIndex`, and add a statement
     * to the transaction for every existing marker whose index changes. Markers without an id (i.e. ones that
     * haven't been added yet) are given a `newIndex`, but are otherwise left to the caller.
     * @param {TransactionBuilder} transaction
     * @param {(RawMarkerData & { newIndex?: number })[]} markers All markers of a single episode/movie. */
    #addReindexStatements(transaction, markers) {
        markers.sort((a, b) => a.start - b.start).forEach((marker, index) => {
            marker.newIndex = index;
        });

        for (const marker of markers) {
            if (marker.id !== undefined && marker.newIndex !== marker.index) {
                transaction.addStatement('UPDATE taggings SET `index`=? WHERE id=?;', [marker.newIndex, marker.id]);
                marker.index = marker.newIndex;
            }
        }
    }

    /**
     * Delete all markers with the given ids.
     * @param {RawMarkerData[]} markers */
    bulkDelete(markers) {
        const transaction = new TransactionBuilder(this.#database);
        for (const marker of markers) {
            transaction.addStatement(`DELETE FROM taggings WHERE id=?;`, [marker.id]);
        }

        const parentIds = this.#parentIdsFromMarkerIds(markers.map(marker => marker.id));
        transaction.exec();
        this.syncExtraData(parentIds);
    }

    /**
     * Retrieve the ids of the episodes/movies that the given markers belong to.
     * @param {number[]} markerIds
     * @returns {number[]} */
    #parentIdsFromMarkerIds(markerIds) {
        // Don't bother with the query if we aren't going to use the result.
        if (!this.shouldWriteExtraData()) {
            return [];
        }

        const ids = markerIds.map(id => parseInt(id)).filter(id => !isNaN(id));
        const parentIds = new Set();
        const chunkSize = 500;
        for (let i = 0; i < ids.length; i += chunkSize) {
            const chunk = ids.slice(i, i + chunkSize);
            const rows = this.#database.all(
                `SELECT DISTINCT metadata_item_id AS id FROM taggings WHERE tag_id=? AND id IN (${chunk.join(',')});`,
                [this.#markerTagId]);
            rows.forEach(row => parentIds.add(row.id));
        }

        return Array.from(parentIds);
    }

    /**
     * A "simple" bulk add operation, where each episode is given the same start and end timestamp.
     * @param {MarkersWithTypeInfo} markerData Existing markers for the given metadata id.
     * @param {number} metadataId Metadata id for the item that encompasses all episodes associated with this action.
     * @param {number} baseStart Marker start, in milliseconds
     * @param {number} baseEnd Marker end, in milliseconds
     * @param {string} markerType Type of marker (intro/credits)
     * @param {number} resolveType The `BulkMarkerResolveType`
     * @param {number[]} ignored List of episode ids to skip. */
    bulkAddSimple(markerData, metadataId, baseStart, baseEnd, markerType, resolveType, ignored=[]) {
        /** @type {CustomBulkAddMap} */
        const bulkMarkerAddData = {};

        /** @type {(offset: number, episode: RawEpisodeData) => number} */
        const realTimestamp = (offset, episode) =>
            (offset < 0 || Object.is(offset, -0)) ? episode.duration + offset : offset;

        const episodeData = this.getEpisodesAuto(metadataId);
        const ignoredEpisodes = new Set(ignored);
        for (const episode of episodeData) {
            if (!ignoredEpisodes.has(episode.id)) {
                bulkMarkerAddData[episode.id] = { start : realTimestamp(baseStart, episode), end : realTimestamp(baseEnd, episode) };
            }
        }

        return this.#bulkAddCore(metadataId, markerData.markers, bulkMarkerAddData, episodeData, markerType, resolveType);
    }

    /**
     * A custom bulk add operation, where each episode can have customized start and end timestamps.
     * @param {MarkersWithTypeInfo} markerData Existing markers for the given metadata id.
     * @param {number} metadataId Metadata id for the item that encompasses all episodes associated with this action.
     * @param {string} markerType Type of marker (intro/credits)
     * @param {number} resolveType The `BulkMarkerResolveType`
     * @param {CustomBulkAddMap} newMarkers The map of episode ids to the custom start/end timestamps. */
    bulkAddCustom(markerData, metadataId, markerType, resolveType, newMarkers) {
        const existingMarkers = markerData.markers;
        const episodeData = this.getEpisodesAuto(metadataId);
        return this.#bulkAddCore(metadataId, existingMarkers, newMarkers, episodeData, markerType, resolveType);
    }

    /**
     * Core operation that adds markers to multiple episodes, with multiple overlapping marker resolution strategies.
     * @param {number} metadataId Metadata id for the item that encompasses all episodes associated with this action.
     * @param {RawMarkerData[]} existingMarkers Existing markers for all episodes that belong to `metadataId`.
     * @param {CustomBulkAddMap} newMarkers The map of episode ids to the new markers to add.
     * @param {RawEpisodeData[]} episodeData The episode data for all items under the given metadata id
     * @param {string} markerType Type of marker (intro/credits)
     * @param {number} resolveType The `BulkMarkerResolveType`
     * @returns {BulkAddResult} */
    /* eslint-disable-next-line complexity */ // TODO: eslint is right, this is massive and should be broken up.
    #bulkAddCore(metadataId, existingMarkers, newMarkers, episodeData, markerType, resolveType) {
        const ignoredEpisodes = new Set();

        // Only need to iterate over episodes that we're attempting to add a marker to,
        // which isn't necessary the same as the ids of episodeData.
        const episodeIds = new Set(Object.keys(newMarkers).map(eid => parseInt(eid)));
        /** @type {{[episodeId: number]: BulkAddResultEntry}} */
        const episodeMarkerMap = {};
        for (const episode of episodeData) {
            // Add data even for ignored markers, purely to make client-side reporting easier.
            episodeMarkerMap[episode.id] = { episodeData : new EpisodeData(episode), existingMarkers : [] };
            if (!episodeIds.has(episode.id)) {
                ignoredEpisodes.add(episode.id);
            }
        }

        existingMarkers.forEach(m => episodeMarkerMap[m.parent_id].existingMarkers.push(new MarkerData(m)));
        Object.values(episodeMarkerMap).forEach(ed => ed.existingMarkers.sort((a, b) => a.start - b.start));

        // For dry runs, we just return all episodes and their associated markers (if any)
        if (resolveType === BulkMarkerResolveType.DryRun) {
            return {
                applied : false,
                episodeMap : episodeMarkerMap
            };
        }

        // Pass 1: Check new markers for invalid bounds (e.g. due to bad "offset from end" timestamps)
        // Not caught in bulkAddSimple/bulkAddCustom directly because we want to return the episode map.
        for (const marker of Object.values(newMarkers)) {
            const negative = marker.start < 0 || marker.end < 0;
            const flipped = marker.start >= marker.end;
            if (negative || flipped) {
                let msg = negative ?
                    `At least one marker's start or end is negative` :
                    `At least one marker's start time is greater than its end time`;

                msg += `. Check the customization table.`;
                return {
                    applied : false,
                    notAppliedReason : msg,
                    episodeMap : episodeMarkerMap,
                };
            }
        }

        // Skip episodes that end at or before the start of their new marker (or have an unknown duration), as truncating the
        // marker to the end of the episode would result in an invalid one. Do this before checking for overlap, since a marker
        // that won't be added can't conflict with existing markers.
        for (const episode of episodeData) {
            if (newMarkers[episode.id]?.start >= episode.duration) {
                Log.verbose(`Skipping bulk add for ${episode.id}, marker starts beyond the end of the episode.`);
                episodeIds.delete(episode.id);
                delete newMarkers[episode.id];
                ignoredEpisodes.add(episode.id);
            }
        }

        // Pass 2: Check existing markers for overlap
        for (const marker of existingMarkers) {
            const newMarker = newMarkers[marker.parent_id];
            if (!newMarker) {
                // Ignored episode.
                continue;
            }

            if (markersOverlap(newMarker.start, newMarker.end, marker)) {
                // Conflict.
                if (resolveType === BulkMarkerResolveType.Fail) {
                    // Still a success, because the user _wants_ this to fail.
                    return {
                        applied : false,
                        notAppliedReason : 'At least one marker overlaps with an existing marker. Check the customization table.',
                        episodeMap : episodeMarkerMap
                    };
                }

                if (resolveType === BulkMarkerResolveType.Ignore) {
                    episodeIds.delete(marker.parent_id);
                    delete newMarkers[marker.parent_id];
                    ignoredEpisodes.add(marker.parent_id);
                }
            }
        }

        // Set of RawMarkerData ids that were edited. Map from RawMarkerData after reindex to map to episodeMap.editedMarkers
        const mergeEdited = new Set();
        // Set of episodeIds that have a normal add. Correlate after reindex with start and end time, map to episodeMap.addedMarkers
        const plainAdd = new Set();
        const transaction = new TransactionBuilder(this.#database);

        // Pass 3: Apply new markers and adjust them as necessary
        for (const episodeId of episodeIds) {
            const newMarker = newMarkers[episodeId];
            const newStart = newMarker.start;
            const duration = episodeMarkerMap[episodeId].episodeData.duration;
            const newEnd = Math.min(duration, newMarker.end);
            // bool vs number shouldn't matter, since it only really matters for backup db purposes, but be consistent.
            const final = (markerType === MarkerType.Credits && newMarker.end >= duration) ? 1 : 0;
            const episodeMarkers = episodeMarkerMap[episodeId].existingMarkers;

            // Process merges and envelops.
            const resolved = this.#resolveOverlap(episodeMarkers, newStart, newEnd, resolveType);
            for (const deleted of resolved.deleted) {
                transaction.addStatement(`DELETE FROM taggings WHERE id=?;`, [deleted.id]);
                (episodeMarkerMap[episodeId].deletedMarkers ??= []).push(deleted);
            }

            const mergeTarget = resolved.mergeTarget;
            if (mergeTarget) {
                mergeTarget.start = resolved.start;
                mergeTarget.end = resolved.end;
                transaction.addStatement(
                    `UPDATE taggings SET time_offset=?, end_time_offset=? WHERE id=?;`,
                    [mergeTarget.start, mergeTarget.end, mergeTarget.id]);
                episodeMarkerMap[episodeId].isAdd = false;
                mergeEdited.add(mergeTarget.id);
            } else {
                this.#addMarkerStatement(transaction, episodeId, resolved.index, newStart, newEnd, markerType, final);
                episodeMarkerMap[episodeId].isAdd = true;
                plainAdd.add(episodeId);
            }
        }

        // Clear existing markers and refill with reindexed markers
        Object.values(episodeMarkerMap).forEach(eg => eg.existingMarkers = []);

        transaction.exec();
        // isAdd is only set (to true or false) for episodes that we actually changed.
        this.syncExtraData(Object.keys(episodeMarkerMap).filter(eid => episodeMarkerMap[eid].isAdd !== undefined));
        const adjustedMarkers = (this.reindex(metadataId)).markers;
        for (const marker of adjustedMarkers) {
            const markerData = new MarkerData(marker);
            const eid = marker.parent_id;
            if (mergeEdited.has(marker.id)) {
                episodeMarkerMap[eid].changedMarker = markerData;
            } else if (plainAdd.has(eid) && marker.start === newMarkers[eid]?.start) {
                // End may be truncated, so only check for start. All the checks above should guarantee
                // that only checking the start is unique.
                episodeMarkerMap[eid].changedMarker = markerData;
            }

            episodeMarkerMap[eid].existingMarkers.push(markerData);
        }

        Object.values(episodeMarkerMap).forEach(eg => eg.existingMarkers.sort((a, b) => a.start - b.start));
        return {
            applied : true,
            episodeMap : episodeMarkerMap,
            ignoredEpisodes : Array.from(ignoredEpisodes)
        };
    }

    /**
     * Determine how a new marker fits in with an item's existing markers, resolving any overlap with them.
     * With Merge, the first overlapping marker is expanded to include the new marker (and any other markers
     * that the expanded marker would overlap), and those other markers are deleted. With Overwrite, all
     * markers that overlap the new marker are deleted. Any other resolve type throws if there's overlap.
     *
     * This doesn't modify anything, it just returns what needs to change.
     * @template {{ start: number, end: number }} T
     * @param {T[]} existingMarkers The item's existing markers, sorted by start time.
     * @param {number} newStart The start of the new marker, in milliseconds.
     * @param {number} newEnd The end of the new marker, in milliseconds.
     * @param {number} resolveType The `BulkMarkerResolveType`.
     * @returns {{ index: number, mergeTarget: T?, start: number, end: number, deleted: T[] }}
     *          The index of the new marker, the existing marker to merge into (if any) along with the
     *          merged marker's new start and end, and the existing markers that should be deleted. */
    #resolveOverlap(existingMarkers, newStart, newEnd, resolveType) {
        const result = { index : existingMarkers.length, mergeTarget : null, start : newStart, end : newEnd, deleted : [] };
        const existingCount = existingMarkers.length;
        for (let i = 0; i < existingCount; ++i) {
            const existing = existingMarkers[i];
            if (existing.end < newStart) {
                continue;
            }

            result.index = i;
            if (!markersOverlap(newStart, newEnd, existing)) {
                // The first marker after the new one, nothing to resolve.
                break;
            }

            // If we have a conflict here, we better be merging or overwriting.
            const isMerge = resolveType === BulkMarkerResolveType.Merge;
            if (!isMerge && resolveType !== BulkMarkerResolveType.Overwrite) {
                throw new ServerError(`Attempted to touch existing markers when the user didn't request it`, 500);
            }

            // When merging, the merged marker might overlap additional markers, which are merged in as well.
            // When overwriting, only remove markers that overlap the new marker itself.
            let endAdj = isMerge ? Math.max(newEnd, existing.end) : newEnd;
            if (!isMerge) {
                result.deleted.push(existing);
            }

            while (i < existingCount - 1 && existingMarkers[i + 1].start <= endAdj) {
                const nextMarker = existingMarkers[++i];
                endAdj = isMerge ? Math.max(endAdj, nextMarker.end) : endAdj;
                result.deleted.push(nextMarker);
            }

            if (isMerge) {
                result.mergeTarget = existing;
                result.start = Math.min(newStart, existing.start);
                result.end = endAdj;
            }

            break;
        }

        return result;
    }

    /**
     * Add a marker to an episode/movie, or edit one of its existing markers, resolving any overlap with the item's
     * other markers using the same rules as bulk add (see #resolveOverlap). All marker changes, including any
     * necessary reindexing, are made in a single transaction.
     *
     * When adding a marker with Merge, the new marker is merged into the existing marker it overlaps, like bulk add.
     * When editing a marker with Merge, the edited marker is kept, and absorbs the markers it overlaps.
     * @param {number} metadataId The episode/movie the marker belongs to.
     * @param {number?} editId The id of the marker to edit, or null to add a new marker.
     * @param {number} startMs The start of the marker, in milliseconds.
     * @param {number} endMs The end of the marker, in milliseconds.
     * @param {string} markerType The type of marker.
     * @param {number} final Whether this is a Credits marker that goes to the end of the item.
     * @param {number} resolveType The `BulkMarkerResolveType`. Fail, Merge, or Overwrite.
     * @returns {SingleMarkerResolveResult} */
    resolveSingleMarker(metadataId, editId, startMs, endMs, markerType, final, resolveType) {
        const typeInfo = this.#mediaTypeFromId(metadataId);
        if (MetadataBaseTypes.indexOf(typeInfo.metadata_type) === -1) {
            throw new ServerError(`Attempting to add marker to a media item that's not a base type!`, 400);
        }

        /** @type {(RawMarkerData & { newIndex?: number })[]} */
        const allMarkers = this.getBaseTypeMarkers(metadataId, typeInfo.metadata_type);
        const edited = allMarkers.find(m => m.id === editId); // undefined when adding a marker
        if (editId !== null && !edited) {
            throw new ServerError(`Marker ${editId} not found for item ${metadataId}`, 400);
        }

        const others = allMarkers.filter(m => m !== edited).sort((a, b) => a.start - b.start);
        if (resolveType === BulkMarkerResolveType.Fail) {
            throwIfOverlapping(others, startMs, endMs);
        }

        const resolved = this.#resolveOverlap(others, startMs, endMs, resolveType);
        const deleted = resolved.deleted;
        let target = edited;
        if (resolved.mergeTarget) {
            if (edited) {
                // The edited marker absorbs the marker it was merged into. If that was the final
                // credits marker, the edited one is now.
                deleted.unshift(resolved.mergeTarget);
                final = (markerType === MarkerType.Credits && deleted.some(m => m.final)) ? 1 : final;
            } else {
                target = resolved.mergeTarget;
            }
        }

        const previous = target ? { start : target.start, end : target.end } : null;
        const transaction = new TransactionBuilder(this.#database);
        for (const marker of deleted) {
            transaction.addStatement(`DELETE FROM taggings WHERE id=?;`, [marker.id]);
        }

        if (target) {
            // Either the new range of the edited marker, or the range of the merged marker.
            target.start = resolved.start;
            target.end = resolved.end;
        }

        if (edited) {
            edited.marker_type = markerType;
            edited.final = final;
            transaction.addStatement(
                'UPDATE taggings SET text=?, time_offset=?, end_time_offset=?, extra_data=? WHERE id=?;',
                [markerType, edited.start, edited.end, ExtraData.get(markerType, final), edited.id]);
        } else if (target) {
            transaction.addStatement(
                `UPDATE taggings SET time_offset=?, end_time_offset=? WHERE id=?;`,
                [target.start, target.end, target.id]);
        }

        const deletedIds = new Set(deleted.map(m => m.id));
        const remaining = allMarkers.filter(m => !deletedIds.has(m.id));
        const added = target ? null : { start : startMs, end : endMs };
        if (added) {
            remaining.push(added);
        }

        this.#addReindexStatements(transaction, remaining);
        if (added) {
            if (final && added.newIndex !== remaining.length - 1) {
                throw new ServerError(`Attempting to make a new marker final, but it won't be the last marker of the item.`, 400);
            }

            this.#addMarkerStatement(transaction, metadataId, added.newIndex, startMs, endMs, markerType, final);
        }

        transaction.exec();
        this.syncExtraData([metadataId]);

        remaining.forEach(m => delete m.newIndex);
        const marker = target ?? this.#getNewMarker(metadataId, startMs, endMs, typeInfo.metadata_type);

        return { marker : marker, isAdd : !target, deleted : deleted, previous : previous };
    }

    /**
     * Deletes all markers of the given type from the given section, both
     * manually modified and Plex-generated markers.
     * @param {number} section
     * @param {number} deleteType
     * @returns {number} */
    nukeSection(section, deleteType) {
        let whereClause = `WHERE m.library_section_id=? AND taggings.tag_id=? AND (`;
        const params = [section, this.#markerTagId];

        let markerTypeFilter = '';
        for (const markerType of Object.values(MarkerType)) {
            if (MarkerEnum.typeMatch(markerType, deleteType)) {
                markerTypeFilter += ` OR taggings.text=?`;
                params.push(markerType);
            }
        }

        if (markerTypeFilter.length === 0) {
            throw new ServerError(`Server delete type ${deleteType} does not match any known marker types.`, 400);
        }

        markerTypeFilter = markerTypeFilter.substring(4);
        whereClause += markerTypeFilter + ')';

        // Determine how many markers we're deleting, purely for reporting
        const countQuery =
`SELECT COUNT(*) AS count FROM taggings
 INNER JOIN metadata_items m ON m.id=taggings.metadata_item_id
 ${whereClause};`;
        const deleteCount = (this.#database.get(countQuery, params)).count;

        const deleteQuery = `
DELETE FROM taggings
WHERE metadata_item_id in (SELECT id FROM metadata_items WHERE library_section_id=?)
    AND tag_id=?
    AND (${markerTypeFilter});`;

        // If we're also keeping media_parts in sync, we need to know which items are affected before deleting anything.
        const affectedItems = this.shouldWriteExtraData() ? this.#database.all(
            `SELECT DISTINCT taggings.metadata_item_id AS id FROM taggings
             INNER JOIN metadata_items m ON m.id=taggings.metadata_item_id
             ${whereClause};`, params).map(row => row.id) : [];

        Log.info(`Attempting to delete ${deleteCount} markers for section ${section}.`);
        Log.tmi(params, deleteQuery + `\nParams`);
        this.#database.run(deleteQuery, params);
        this.syncExtraData(affectedItems);
        return deleteCount;
    }

    /**
     * In previous versions of this application, the thumb_url column of the taggings table
     * was commandeered to indicate when a marker had been last modified, and whether the marker
     * was user-created. Remove that and rely on our own marker actions database. */
    removeThumbUrlHack() {
        const hackCountQuery = `SELECT COUNT(*) AS count FROM taggings WHERE tag_id=? AND LENGTH(thumb_url) > 0;`;
        const count = (this.#database.get(hackCountQuery, [this.#markerTagId])).count;
        Log.info(`removeThumbUrlHack - Removing ${count} hacked thumb_url entries.`);
        const query = `UPDATE taggings SET thumb_url='' WHERE tag_id=? AND LENGTH(thumb_url) > 0;`;
        this.#database.run(query, [this.#markerTagId]);
    }

    /**
     * Retrieve chapters.
     * @param {number} metadataId
     * @returns {ChapterMap} */
    getMediaChapters(metadataId) {
        let query = `
SELECT media_parts.extra_data AS extra_data, b.id AS id FROM media_parts
INNER JOIN media_items ON media_parts.media_item_id=media_items.id
INNER JOIN metadata_items b ON media_items.metadata_item_id=b.id`;

        let where = '';
        const mediaInfo = this.#mediaTypeFromId(metadataId);
        switch (mediaInfo.metadata_type) {
            case MetadataType.Show:
                query += `\nINNER JOIN metadata_items p ON b.parent_id=p.id`;
                where = `p.parent_id`;
                break;
            case MetadataType.Season:
                where = `b.parent_id`;
                break;
            case MetadataType.Episode:
                where = `b.id`;
                break;
            case MetadataType.Movie:
                where = `b.id`;
                break;
            default: throw new ServerError(`Unexpected metadata type ${mediaInfo.metadata_type} in getMediaChapters`, 400);
        }

        query += ` WHERE ${where}=?;`;

        // TODO: Better multi-version/stacked items. Currently, the last media item we parse
        // that has chapter data wins.
        const data = (this.#database.all(query, [metadataId]));
        if (!data) {
            throw new ServerError(`No underlying media items found for metadata id ${metadataId}`, 400);
        }

        /** @type {ChapterMap} */
        const result = {};
        for (const baseItem of data) {
            const baseId = baseItem.id;
            if (!baseItem.extra_data) {
                // Last version wins, but don't overwrite with empty data if we already have something set.
                result[baseId] ??= [];
                continue;
            }

            try {
                /** @type {{ name : string, start : number, end : number }[]} */
                const rawChapters = this.#getChapterJson(baseItem.extra_data);
                if (!rawChapters || rawChapters.length === 0) {
                    result[baseId] ??= [];
                    continue;
                }

                /** @type {ChapterData[]} */
                const chapters = [];
                for (const chapter of rawChapters) {
                    const start = parseInt(chapter.start * 1000); // Stored as decimal seconds, convert to ms.

                    // If the start of a chapter is the end of the previous chapter, decrease
                    // the previous end to avoid overlap.
                    if (chapters.length && start === chapters[chapters.length - 1].end) {
                        --chapters[chapters.length - 1].end;
                    }

                    chapters.push({
                        name : chapter.name,
                        index : chapters.length,
                        start : start,
                        end : parseInt(chapter.end * 1000)
                    });
                }


                result[baseId] = chapters;
            } catch (e) {
                throw new ServerError(`Unexpected chapter data, could not convert to object`, 500);
            }
        }

        return result;
    }

    /**
     * Parse chapter data from the given extraData
     * @param {string} extraData
     * @returns {{ name : string, start : number, end : number }[]?} */
    #getChapterJson(extraData) {
        if (!ExtraData.isLegacy) {
            try {
                const chapters = JSON.parse(extraData)['pv:chapters'];
                if (chapters) {
                    return JSON.parse(chapters).Chapters?.Chapter;
                }
            } catch (ex) {
                Log.warn('getChapterJson - Expected PMS >=1.40 to have JSON chapter data, but it could not be found.');
            }
        }

        const chapterStart = extraData.indexOf('pv%3Achapters=');
        if (chapterStart === -1) {
            return;
        }

        let chapterEnd = extraData.indexOf('&', chapterStart);
        if (chapterEnd === -1) {
            chapterEnd = extraData.length;
        }

        return JSON.parse(decodeURIComponent(extraData.substring(chapterStart + 14, chapterEnd))).Chapters?.Chapter;
    }
}

export { PlexQueryManager, Instance as PlexQueries, ExtraData, MetadataType };
