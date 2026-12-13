import { ContextualLog } from '../Shared/ConsoleLog.js';

import { MarkerEnum, supportedMarkerType } from '../Shared/MarkerType.js';
import { ServerEventHandler, ServerEvents } from './ServerEvents.js';
import { Config } from './Config/MarkerEditorConfig.js';
import LegacyMarkerBreakdown from './LegacyMarkerBreakdown.js';
import MarkerBreakdown from '../Shared/MarkerBreakdown.js';

/** @typedef {!import('./SqliteDatabase').default} SqliteDatabase */
/** @typedef {!import('./PlexQueryManager').RawMarkerData} RawMarkerData */
/** @typedef {!import('../Shared/MarkerBreakdown').MarkerBreakdownMap} MarkerBreakdownMap */
/** @typedef {!import('../Shared/PlexTypes').MarkerAction} MarkerAction */

/**
 * @typedef {{[markerId: number] : MarkerQueryResult}} MarkerMap
 * @typedef {{[metadataId: number] : MarkerSectionNode}} MarkerSectionMap
 * @typedef {{[metadataId: number] : MarkerShowNode}} MarkerShowMap
 * @typedef {{[metadataId: number] : MarkerSeasonNode}} MarkerSeasonMap
 * @typedef {{[metadataId: number] : MarkerEpisodeNode}} MarkerEpisodeMap
 * @typedef {{[metadataId: number] : MarkerMovieNode}} MarkerMovieMap
 * @typedef {number} MarkerId
 * @typedef {{
 *     id : number,
 *     marker_type : string,
 *     start : number,
 *     end : number,
 *     parent_id : number,
 *     season_id : number,
 *     show_id : number,
 *     tag_id : number,
 *     section_id : number}} MarkerQueryResult
 * @typedef {{ id: number, season_id: number, show_id: number, section_id: number }} MediaItemQueryResult
 * @typedef {{ section_id: number, show_id: number, season_id: number }} BaseItemLocation
 * @typedef {{ item_count: number, item_max: number, changed_at: number, marker_max: number, marker_count: number }} SectionStamp
 * @typedef {{ mainData: MarkerBreakdownMap, seasonData: { [seasonId: number]: MarkerBreakdownMap } }} TreeStats
 */


const Log = ContextualLog.Create('MarkerCache');

/**
 * Extension of MarkerBreakdown to handle the parent hierarchy that the client-side breakdown doesn't have.
 */
class ServerMarkerBreakdown extends MarkerBreakdown {
    /** @type {MarkerNodeBase|null} */
    #parent;

    /** @param {MarkerNodeBase|null} parent */
    constructor(parent=null) {
        super();
        this.#parent = parent;
    }

    delta(oldCount, delta) {
        super.delta(oldCount, delta);
        this.#parent?.markerBreakdown.delta(oldCount, delta);
    }

    initBase() {
        super.initBase();
        this.#parent?.markerBreakdown.initBase();
    }

    removeBase(bucket) {
        super.removeBase(bucket);
        this.#parent?.markerBreakdown.removeBase(bucket);
    }
}

/** Base class for a node in the {@linkcode MarkerCacheManager}'s hierarchical data. */
class MarkerNodeBase {
    /** @type {ServerMarkerBreakdown} */
    markerBreakdown;
    /** @param {MarkerNodeBase|null} parent */
    constructor(parent=null) {
        this.markerBreakdown = new ServerMarkerBreakdown(parent);
    }
}

/** Representation of a library section in the marker cache. */
class MarkerSectionNode extends MarkerNodeBase {
    /** @type {MarkerShowMap|MarkerMovieMap} */
    items = {};
    constructor() {
        super(null);
    }
}

/** Represents the lowest-level media node, i.e. a node that can have markers added to it. */
class BaseItemNode extends MarkerNodeBase {

    /** @type {MarkerId[]} */
    markers = [];
    /** The current bucket key for this breakdown, which indicates the number of both intros and credits. */
    #currentKey = 0;

    /** @param {MarkerNodeBase} */
    constructor(parent) {
        super(parent);
        this.markerBreakdown.initBase();
    }

    /**
     * Add the given marker to the breakdown cache.
     * @param {MarkerQueryResult} markerData */
    add(markerData) {
        this.#deltaBase(markerData, 1);
    }

    /**
     * Remove the given marker to the breakdown cache.
     * @param {MarkerQueryResult} markerData */
    remove(markerData) {
        this.#deltaBase(markerData, -1);
    }

    /**
     * Remove this item from its parents' breakdowns, e.g. because it moved to a different library. */
    detach() {
        this.markerBreakdown.removeBase(this.#currentKey);
    }

    /**
     * Signals the addition/removal of a marker.
     * @param {MarkerQueryResult} markerData
     * @param {number} multiplier 1 if we're adding a marker, -1 if we're removing one */
    #deltaBase(markerData, multiplier) {
        // TODO: temporary. Make sure that base items only have a single "active" bucket, it doesn't
        //       make sense for a single episode/movie to have multiple buckets.
        Log.assert(this.markerBreakdown.buckets() === 1, 'A base item should only have a single bucket.');
        // Silently ignore unsupported marker types.
        // TODO: better support for unsupported types (i.e. commercials)
        if (!supportedMarkerType(markerData.marker_type)) {
            return;
        }

        const deltaReal = MarkerBreakdown.deltaFromType(multiplier, markerData.marker_type);
        this.markerBreakdown.delta(this.#currentKey, deltaReal);
        this.#currentKey += deltaReal;
    }
}

/** Representation of a movie in the marker cache. */
class MarkerMovieNode extends BaseItemNode {
    /** @param {MarkerSectionNode} parent */
    constructor(parent) {
        super(parent);
    }
}

/** Representation of a TV show in the marker cache. */
class MarkerShowNode extends MarkerNodeBase {
    /** @type {MarkerSeasonMap} */
    seasons = {};

    /** @param {MarkerSectionNode} parent */
    constructor(parent) {
        super(parent);
    }
}

/** Representation of a season of a TV show in the marker cache. */
class MarkerSeasonNode extends MarkerNodeBase {
    /** @type {MarkerEpisodeMap} */
    episodes = {};

    /** @param {MarkerShowNode} parent */
    constructor(parent) {
        super(parent);
    }
}

/** Representation of an episode of a TV show in the marker cache. */
class MarkerEpisodeNode extends BaseItemNode {
    /** @param {MarkerSeasonNode} parent */
    constructor(parent) {
        super(parent);
    }
}

/**
 * Singleton cache manager instance
 * @type {MarkerCacheManager}
 * @readonly */ // Externally readonly
let Instance;

ServerEventHandler.on(ServerEvents.ReloadMarkerStats, (enabled, db, tagId, resolve) => {
    MarkerCacheManager.Close();
    LegacyMarkerBreakdown.Clear();
    if (enabled) {
        try {
            MarkerCacheManager.Create(db, tagId);
        } catch (err) {
            // Like a failure during startup, fall back to legacy stats until the next restart.
            Log.error(err.message, 'Failed to rebuild marker cache');
            Log.error('Extended marker statistics will not be available until the server is restarted.');
            Config.disableExtendedMarkerStats();
        }
    }

    resolve();
});

/**
  * The MarkerCacheManager class compiles information about all markers present in the database.
  */
class MarkerCacheManager {
    /**
     * Instantiate the singleton MarkerCacheManager.
     * @param {SqliteDatabase} database The connection to the Plex database.
     * @param {number} tagId The tag_id in the Plex database that corresponds to markers. */
    static Create(database, tagId) {
        if (Instance) {
            Log.warn(`Marker cache already initialized, we shouldn't do it again!`);
        }

        // Only replace the current instance if the new cache is built successfully.
        const instance = new MarkerCacheManager(database, tagId);
        instance.#init();
        Instance = instance;
        return Instance;
    }

    static Close() { Instance = null; }

    /** All markers in the database.
     * @type {MarkerMap} */
    #allMarkers = {};

    /** All markers, arranged in a section > show > season > episode hierarchy
     * @type {MarkerSectionMap} */
    #markerHierarchy = {};

    /** Ids of all movies/episodes in the database, along with the library section/show/season they belong to.
     * @type {Map<number, BaseItemLocation>} */
    #allBaseItems = new Map();

    /** The tag_id in the Plex database that corresponds to markers.
     * @type {number} */
    #tagId;

    /** The connection to the Plex database.
     * @type {SqliteDatabase} */
    #database;

    /** The number of markers in {@linkcode #allMarkers}, so we don't have to count them every time we check for changes.
     * @type {number} */
    #markerCount = 0;

    /**
     * The state of the database the last time each library section was fully synced with it. See {@linkcode syncSection}.
     * `untracked` is the number of markers in the database that weren't cached at the time, e.g. because their
     * item doesn't exist, or because they were added to a different library that hasn't been synced yet.
     * `data_version` is the database's data_version the last time we made sure the section was up to date.
     * @type {Map<number, SectionStamp & { untracked: number, data_version: number, synced_at: number }>} */
    #sectionStamps = new Map();

    /** The number of times we fully synced a library section with the database, for tests. */
    #fullSyncs = 0;

    /** The id of the last change a sync found in each library section. See {@linkcode sectionChangeId}.
     * @type {Map<number, number>} */
    #sectionChanges = new Map();

    /** The id of the last change any sync found. Shared between instances, so a new cache never reuses an id. */
    static #lastChangeId = 0;

    /** How long a library section can go without being fully synced, in case something changed that its stamp doesn't catch. */
    static #MaxSyncAge = 5 * 60 * 1000;

    /**
     * Instantiate a MarkerCache.
     * @param {SqliteDatabase} database The connection to the Plex database.
     * @param {number} tagId The tag_id in the Plex database that corresponds to markers. */
    constructor(database, tagId) {
        this.#database = database;
        this.#tagId = tagId;
    }

    /**
     * Clear out and rebuild the marker cache. */
    reinitialize() {
        this.#allMarkers = {};
        this.#markerHierarchy = {};
        this.#allBaseItems = new Map();
        this.#markerCount = 0;
        this.#sectionStamps = new Map();
        this.#sectionChanges = new Map();
        this.#init();
    }

    /**
     * Build the marker cache for the entire Plex server. */
    #init() {
        Log.info('Gathering markers...');
        const start = Date.now();
        // Grab these before everything else, so anything that changes while we build the cache is synced later.
        const dataVersion = this.#dataVersion();
        const globalStamp = this.#database.get(MarkerCacheManager.#globalStampQuery, [this.#tagId, this.#tagId]);
        // Note: Creating separate queries for relevant markers and all media items, then combining them
        //       ourselves is _significantly_ faster than combining it into a single query.
        /** @type {MarkerQueryResult[]} */
        const markers = this.#database.all(MarkerCacheManager.#markerOnlyQuery, [this.#tagId]);
        /** @type {MediaItemQueryResult[]} */
        const media = this.#database.all(MarkerCacheManager.#mediaOnlyQuery);
        const end = Date.now();
        Log.verbose(`Queried all markers (${markers.length} in ${((end - start) / 1000).toFixed(2)} seconds), analyzing...`);
        /** @type {{ [mediaId: number]: MediaItemQueryResult }} */
        const mediaMap = {};
        for (const mediaItem of media) {
            mediaMap[mediaItem.id] = mediaItem;
            this.#baseItemNode(mediaItem.id, mediaItem);
            const stamp = this.#sectionStamps.get(mediaItem.section_id);
            if (stamp) {
                ++stamp.item_count;
                stamp.item_max = Math.max(stamp.item_max, mediaItem.id);
            } else {
                this.#sectionStamps.set(mediaItem.section_id,
                    { ...globalStamp, item_count : 1, item_max : mediaItem.id, data_version : dataVersion, synced_at : start });
            }
        }

        let missingData = 0;
        for (const marker of markers) {
            const baseItem = mediaMap[marker.parent_id];
            if (baseItem) {
                marker.season_id = baseItem.season_id;
                marker.show_id = baseItem.show_id;
                marker.tag_id = this.#tagId;
                marker.section_id = baseItem.section_id;
                this.#addMarkerData(marker);
            } else {
                ++missingData;
            }
        }

        if (missingData > 0) {
            Log.warn(`Found ${missingData} marker(s) without an associated media item, these can't be tracked. ` +
                `Optimizing you database and cleaning bundles may remove these.`);
        }

        for (const stamp of this.#sectionStamps.values()) {
            stamp.untracked = globalStamp.marker_count - this.#markerCount;
        }

        Log.verbose(`Analyzed all markers in ${Date.now() - end}ms (${((Date.now() - start) / 1000).toFixed(2)} seconds total)`);
        Log.info(`Cached ${markers.length} markers, starting server...`);
    }

    /**
     * Remove the marker with the given id from the cache.
     * @param {number} markerId The marker id of the marker to delete from the cache. */
    removeMarkerFromCache(markerId) {
        const markerData = this.#allMarkers[markerId];
        if (!markerData) {
            Log.warn(`The marker we're attempting to delete isn't in our cache. That's not right!`);
            return;
        }

        delete this.#allMarkers[markerId];
        --this.#markerCount;
        const baseItem = this.#drillDown(markerData);
        baseItem.remove(markerData);
        baseItem.markers = baseItem.markers.filter(marker => marker !== markerId);
    }

    /**
     * Add a new marker to the cache with the given marker id.
     * Assumes the marker has already been added to the database.
     * @param {MarkerQueryResult} marker */
    addMarkerToCache(marker) {
        marker.tag_id = this.#tagId;
        this.#addMarkerData(marker);
    }

    /**
     * Update the type and timings of a cached marker after it was edited in the database.
     * @param {number} markerId
     * @param {string} markerType
     * @param {number} start
     * @param {number} end */
    updateMarkerInCache(markerId, markerType, start, end) {
        const markerData = this.#allMarkers[markerId];
        if (!markerData) {
            // Can happen if someone else added the marker after the section was last synced. The next sync will add it.
            Log.verbose(`Marker ${markerId} isn't in our cache, not updating it.`);
            return;
        }

        if (markerData.marker_type !== markerType) {
            const baseItem = this.#drillDown(markerData);
            baseItem.remove(markerData);
            markerData.marker_type = markerType;
            baseItem.add(markerData);
        }

        markerData.start = start;
        markerData.end = end;
    }

    /**
     * Retrieve {@link MarkerBreakdown} statistics for the given library section.
     * @param {number} sectionId The library section to iterate over.
     * @returns {MarkerBreakdown|false} */
    getSectionOverview(sectionId) {
        try { // This _really_ shouldn't fail, but ¯\_(ツ)_/¯
            return this.#markerHierarchy[sectionId].markerBreakdown.data();
        } catch (ex) {
            Log.error(ex.message, 'Something went wrong when gathering the section overview');
            Log.error('Attempting to fall back to markerBreakdownCache data.');
            return false;
        }
    }

    /**
     * Retrieve marker breakdown stats for a top-level library item (i.e. a movie or an entire show).
     * @param {number} metadataId The metadata id for the TV Show/movie
     * @returns {MarkerBreakdownMap|false} */
    getTopLevelStats(metadataId) {
        const item = this.#topLevelItemFromId(metadataId);
        if (!item) {
            Log.error(`Didn't find the right section for show:${metadataId}. Marker breakdown will not be available`);
            // Attempt to update the cache after the fact.
            this.#tryUpdateCache(MarkerCacheManager.#showMarkerQuery, metadataId);
            return false;
        }

        return item.markerBreakdown.data();
    }

    /**
     * Retrieve marker breakdown stats for a given season of a show.
     * @param {number} showId The metadata id of the show that `seasonId` belongs to.
     * @param {number} seasonId The metadata id of the season. */
    getSeasonStats(showId, seasonId) {
        // Like topLevelItemFromId, just the show's metadataId is okay.
        /** @type {MarkerShowNode} */
        const show = this.#topLevelItemFromId(showId);
        if (!show) {
            Log.error(`Didn't find the right section for show:${showId}. Marker breakdown will not be available`);
            this.#tryUpdateCache(MarkerCacheManager.#showMarkerQuery, showId);
            return null;
        }

        // Show exists, but season is new? Try to update.
        if (!show.seasons[seasonId]) {
            this.#tryUpdateCache(MarkerCacheManager.#seasonMarkerQuery, seasonId);
        }

        return show.seasons[seasonId]?.markerBreakdown.data();
    }

    /**
     * Retrieve marker breakdown stats for a given show, along with individual season stats.
     * @param {number} showId The metadata id of the show to retrieve data for.
     * @returns {TreeStats|false} */
    getTreeStats(showId) {
        /** @type {MarkerShowNode} */
        const show = this.#topLevelItemFromId(showId);
        if (!show) { return null; }

        const treeData = {
            mainData : show.markerBreakdown.data(),
            seasonData : {}
        };

        // Movies are also top-level items, but don't have any seasons.
        for (const [seasonId, seasonData] of Object.entries(show.seasons ?? {})) {
            treeData.seasonData[seasonId] = seasonData.markerBreakdown.data();
        }

        return treeData;
    }

    /**
     * Return whether a marker with the given id exists in the database
     * @param {number} markerId */
    markerExists(markerId) {
        return !!this.#allMarkers[markerId];
    }

    /**
     * Return whether the given base id (movie/episode) exists in the database.
     * Used by backup manager to check whether a purged marker is associated with an item
     * that actually exists.
     * @param {number} metadataId */
    baseItemExists(metadataId) {
        return this.#allBaseItems.has(metadataId);
    }

    /**
     * Return whether the given base id (movie/episode) exists in the given library section.
     * @param {number} metadataId
     * @param {number} sectionId */
    baseItemInSection(metadataId, sectionId) {
        return this.#allBaseItems.get(metadataId)?.section_id === sectionId;
    }

    /**
     * Create a map of existing markers relevant to the given deleted marker actions.
     * Markers are grouped by the ids of the given actions, even if the item has since moved to a different show/season.
     * @param {MarkerAction[]} deletedMarkers */
    existingMarkerMapFromDeletes(deletedMarkers) {
        /** @typedef {{ [start: number]: { [end: number]: number } }} TimingMap */
        // Don't rely on the action's show/season to find the base item's markers, as they might be out of date.
        /** @type {Map<number, TimingMap>} */
        const baseItemMarkers = new Map(deletedMarkers.map(marker => [marker.parent_id, {}]));
        for (const marker of Object.values(this.#allMarkers)) {
            const timingMap = baseItemMarkers.get(marker.parent_id);
            if (timingMap) {
                (timingMap[marker.start] ??= {})[marker.end] = marker.id;
            }
        }

        /**
         * Map show to season to episode to start timestamp to end timestamp to existing marker.
         * For movies, show/season are -1, and the movie is the episode.
         * @type {{ [showId: number]: { [seasonId: number]: { [baseId: number]: TimingMap  } } }} */
        const existingMarkerMap = {};
        for (const marker of deletedMarkers) {
            if (this.baseItemInSection(marker.parent_id, marker.section_id)) {
                const seasonMap = (existingMarkerMap[marker.show_id] ??= {})[marker.season_id] ??= {};
                seasonMap[marker.parent_id] = baseItemMarkers.get(marker.parent_id);
            }
        }

        return existingMarkerMap;
    }

    /**
     * Deletes all markers of the given type from the given section.
     * @param {number} sectionId
     * @param {number} deleteType */
    nukeSection(sectionId, deleteType) {
        let removed = 0;
        const allMarkers = Object.values(this.#allMarkers);
        for (const marker of allMarkers) {
            if (marker.section_id === sectionId && MarkerEnum.typeMatch(marker.marker_type, deleteType)) {
                this.removeMarkerFromCache(marker.id);
                ++removed;
            }
        }

        Log.info(`Removed ${removed} markers from the cache due to section delete.`);
        return removed;
    }

    /**
     * Make sure all movies/episodes in the given library section, along with their markers, are cached in the
     * right place. The cache is only fully built at startup, so libraries created after that won't be cached,
     * and items that moved between libraries will still be cached in their old library.
     *
     * Reading the whole section is expensive, so it's skipped if a few cheap aggregates of the database
     * haven't changed since the last time we did it (or since the cache was built), and those are skipped too
     * if nobody else wrote to the database since we last checked. Plex keeps running while we do, so this must
     * be called before relying on the cache to have every item/marker in a section.
     * @param {number} sectionId
     * @param {boolean} force Whether to sync the section even if nothing looks like it changed. */
    syncSection(sectionId, force=false) {
        /** @type {SectionStamp} */
        let stamp;
        /** @type {MediaItemQueryResult[]} */
        let items;
        /** @type {MediaItemQueryResult[]} */
        let movedOut = [];
        /** @type {Set<number>} */
        const deleted = new Set();
        /** @type {MarkerQueryResult[]} */
        let markers;
        /** @type {number} */
        let dataVersion;
        try {
            // Grab these before reading the section, so anything that changes while we read it is synced next time.
            dataVersion = this.#dataVersion();
            const last = this.#sectionStamps.get(sectionId);
            if (!force && last && last.data_version === dataVersion && Date.now() - last.synced_at <= MarkerCacheManager.#MaxSyncAge) {
                return; // Nobody else wrote to the database since we last made sure the section was up to date.
            }

            stamp = this.#database.get(MarkerCacheManager.#sectionStampQuery, [this.#tagId, this.#tagId, sectionId]);
            if (!force && this.#upToDate(sectionId, stamp)) {
                last.data_version = dataVersion;
                return;
            }

            // Query everything before modifying the cache, so a failure doesn't leave it half-updated.
            items = this.#database.all(MarkerCacheManager.#sectionMediaQuery, [sectionId]);
            const inSection = new Set(items.map(item => item.id));
            for (const [id, location] of this.#allBaseItems) {
                if (location.section_id === sectionId && !inSection.has(id)) {
                    deleted.add(id);
                }
            }

            // Items moved to another library are moved, and anything else was deleted from Plex.
            if (deleted.size > 0) {
                movedOut = this.#database.all(MarkerCacheManager.#mediaQueryBase + ` AND base.id IN (${[...deleted].join(',')});`);
                movedOut.forEach(item => deleted.delete(item.id));
            }

            markers = this.#database.all(MarkerCacheManager.#sectionMarkerQuery, [this.#tagId, sectionId]);
        } catch (err) {
            Log.error(err.message, `Unable to update the marker cache for section ${sectionId}`);
            return;
        }

        ++this.#fullSyncs;
        const { itemMap, changed } = this.#syncItems(sectionId, items, movedOut, deleted);
        if (this.#syncMarkers(sectionId, itemMap, markers)) {
            changed.add(sectionId);
        }

        for (const changedSection of changed) {
            this.#sectionChanges.set(changedSection, ++MarkerCacheManager.#lastChangeId);
        }

        // Set this after updating the cache, since it depends on the number of markers we now know about.
        this.#sectionStamps.set(sectionId,
            { ...stamp, untracked : stamp.marker_count - this.#markerCount, data_version : dataVersion, synced_at : Date.now() });
    }

    /**
     * Update the cached movies/episodes of the given section to match the database.
     * @param {number} sectionId
     * @param {MediaItemQueryResult[]} items All movies/episodes in the section.
     * @param {MediaItemQueryResult[]} movedOut Items we thought were in this section, but moved to a different one.
     * @param {Set<number>} deleted Ids of items we thought were in this section, but were deleted.
     * @returns {{ itemMap: Map<number, MediaItemQueryResult>, changed: Set<number> }} All items in or moved out of the
     *          section, and the sections whose items changed (including the other section of items that moved). */
    #syncItems(sectionId, items, movedOut, deleted) {
        /** @type {Set<number>} */
        const changed = new Set();

        // Drop deleted items so we don't keep looking for them, just like they'd be dropped if we rebuilt the cache.
        for (const id of deleted) {
            for (const markerId of this.#removeBaseItemNode(id, this.#allBaseItems.get(id))?.markers ?? []) {
                delete this.#allMarkers[markerId];
                --this.#markerCount;
            }

            this.#allBaseItems.delete(id);
        }

        if (deleted.size > 0) {
            changed.add(sectionId);
            Log.verbose(`Removed ${deleted.size} deleted item(s) from section ${sectionId}`);
        }

        /** @type {Map<number, MediaItemQueryResult>} */
        const itemMap = new Map();
        for (const item of items.concat(movedOut)) {
            itemMap.set(item.id, item);
            const cached = this.#allBaseItems.get(item.id);
            if (!cached || cached.section_id !== item.section_id
                || cached.show_id !== item.show_id || cached.season_id !== item.season_id) {
                changed.add(item.section_id);
                if (cached) {
                    changed.add(cached.section_id);
                }
            }

            this.#baseItemNode(item.id, item);
        }

        return { itemMap, changed };
    }

    /**
     * Update the cached markers of the given section to match the database, after its items were synced.
     * @param {number} sectionId
     * @param {Map<number, MediaItemQueryResult>} itemMap
     * @param {MarkerQueryResult[]} markers All markers in the section.
     * @returns {boolean} Whether any markers were added, edited, or deleted by someone else. */
    #syncMarkers(sectionId, itemMap, markers) {
        let added = 0;
        let edited = 0;
        /** @type {Set<number>} */
        const inSection = new Set();
        for (const marker of markers) {
            const item = itemMap.get(marker.parent_id);
            if (!item) {
                continue;
            }

            inSection.add(marker.id);
            const cached = this.#allMarkers[marker.id];
            if (cached) {
                if (cached.marker_type !== marker.marker_type || cached.start !== marker.start || cached.end !== marker.end) {
                    this.updateMarkerInCache(marker.id, marker.marker_type, marker.start, marker.end);
                    ++edited;
                }

                continue;
            }

            marker.season_id = item.season_id;
            marker.show_id = item.show_id;
            marker.tag_id = this.#tagId;
            marker.section_id = item.section_id;
            this.#addMarkerData(marker);
            ++added;
        }

        // Anything else we think is in this section was deleted by someone else.
        let removed = 0;
        for (const marker of Object.values(this.#allMarkers)) {
            if (marker.section_id === sectionId && !inSection.has(marker.id)) {
                this.removeMarkerFromCache(marker.id);
                ++removed;
            }
        }

        if (added === 0 && edited === 0 && removed === 0) {
            return false;
        }

        Log.info(`Found ${added} new, ${edited} edited, and ${removed} deleted marker(s) in section ${sectionId}`);
        return true;
    }

    /** The number of times a library section was fully synced with the database. Only used by tests. */
    fullSyncCount() { return this.#fullSyncs; }

    /**
     * Return an id that's updated every time a sync finds that movies/episodes or markers in the given library section
     * were changed by someone else (or 0 if one never did), so others can tell whether data that depends on the
     * section is out of date. Ids are never reused, even if the cache is rebuilt.
     * @param {number} sectionId */
    sectionChangeId(sectionId) {
        return this.#sectionChanges.get(sectionId) ?? 0;
    }

    /** Return the id of the last change any sync found (or 0 if one never did). See {@linkcode sectionChangeId}. */
    lastChangeId() { return MarkerCacheManager.#lastChangeId; }

    /**
     * Return the database's data_version, which changes every time another connection (e.g. Plex) commits a change
     * to it, but not when we do. Unlike everything else, this doesn't read any tables, so it's essentially free. */
    #dataVersion() {
        return this.#database.get('PRAGMA data_version;').data_version;
    }

    /**
     * Determine whether the given section's items and markers can't have changed since it was last synced.
     * @param {number} sectionId
     * @param {SectionStamp} stamp The current state of the database. */
    #upToDate(sectionId, stamp) {
        const last = this.#sectionStamps.get(sectionId);
        if (!last
            || Date.now() - last.synced_at > MarkerCacheManager.#MaxSyncAge
            || last.item_count !== stamp.item_count
            || last.item_max !== stamp.item_max
            || last.changed_at !== stamp.changed_at
            // Markers we add or delete ourselves are added to/removed from the cache, so if the number of markers we
            // don't know about changed, someone else added or deleted markers (e.g. Plex deleting a marker we added).
            || stamp.marker_count - this.#markerCount !== last.untracked) {
            return false;
        }

        if (last.marker_max !== stamp.marker_max) {
            // Markers we added or deleted ourselves change the marker stamp too, but don't require a sync. Marker
            // ids are never reused, so only markers we don't know about with a higher id than before were added by
            // someone else. If the highest id went down, the marker with that id was deleted.
            const added = this.#database.all(MarkerCacheManager.#newMarkersQuery, [this.#tagId, last.marker_max]);
            if (added.some(marker => !(marker.id in this.#allMarkers))) {
                return false;
            }

            last.marker_max = stamp.marker_max;
        }

        return true;
    }

    /**
     * Attempts to add additional markers to a show/series if none were previously found.
     * This can happen if the user is (inadvisably) running PMS and adding shows/episodes
     * after the initial startup of this server.
     * @param {string} query The query to run on the database
     * @param {number} metadataId */
    #tryUpdateCache(query, metadataId) {
        try {
            /** @type {MarkerQueryResult[]} */
            const rows = this.#database.all(query, [metadataId]);
            if (this.#topLevelItemFromId(metadataId)) {
                return Log.verbose('tryUpdateCache: Multiple update requests fired for this item, ignoring this one.');
            }

            let markerCount = 0;
            for (const row of rows) {
                this.#addMarkerData(row);
                if (row.tag_id !== this.#tagId) {
                    continue;
                }

                ++markerCount;
            }

            Log.info(`tryUpdateCache: Cached ${markerCount} markers for metadata item ${metadataId}`);
        } catch (err) {
            Log.error(`Unable to update marker cache for metadata item ${metadataId}`);
        }
    }

    /**
     * @param {number} metadataId */
    #topLevelItemFromId(metadataId) {
        // Just a metadataId is okay. Someone would need thousands of libraries before
        // the perf hit of looking for the right section was noticeable.
        for (const section of Object.values(this.#markerHierarchy)) {
            if (section.items[metadataId]) {
                return section.items[metadataId];
            }
        }

        return null;
    }

    /**
     * Return the episode in the season associated with the given marker.
     * @param {MarkerQueryResult} markerData
     * @returns {BaseItemNode} */
    #drillDown(markerData) {
        if (markerData.show_id === -1) {
            return this.#markerHierarchy[markerData.section_id].items[markerData.parent_id];
        }

        return this.#markerHierarchy[markerData.section_id]
            .items[markerData.show_id]
            .seasons[markerData.season_id]
            .episodes[markerData.parent_id];
    }

    /**
     * Add the given row to the marker cache.
     * Note that the row doesn't necessarily have a marker associated with it.
     * If it doesn't, we still want to create an entry for the episode the row represents.
     * @param {MarkerQueryResult} tag The row to (potentially) add to our cache. */
    #addMarkerData(tag) {
        const isMarker = tag.tag_id === this.#tagId;
        const base = this.#baseItemNode(tag.parent_id, tag);
        if (isMarker) {
            base.add(tag);
            base.markers.push(tag.id);

            if (tag.id in this.#allMarkers) {
                Log.warn(`Found marker id ${tag.id} multiple times, that's not right!`);
            } else {
                ++this.#markerCount;
            }

            this.#allMarkers[tag.id] = tag;
        }
    }

    /**
     * Return the node for the given movie/episode, adding it to the hierarchy if it doesn't exist. This ensures
     * we track all base media items, even if they currently don't have markers. If the item was cached in a
     * different library/show/season, it (and its markers) are moved to the given location.
     * @param {number} metadataId
     * @param {BaseItemLocation} location
     * @returns {BaseItemNode} */
    #baseItemNode(metadataId, location) {
        const cached = this.#allBaseItems.get(metadataId);
        const moved = cached && (cached.section_id !== location.section_id
            || cached.show_id !== location.show_id
            || cached.season_id !== location.season_id);
        const thisSection = this.#markerHierarchy[location.section_id] ??= new MarkerSectionNode();
        /** @type {BaseItemNode} */
        let base;
        if (location.show_id === -1) {
            base = thisSection.items[metadataId] ??= new MarkerMovieNode(thisSection);
        } else {
            /** @type {MarkerShowNode} */
            const show = thisSection.items[location.show_id] ??= new MarkerShowNode(thisSection);
            const season = show.seasons[location.season_id] ??= new MarkerSeasonNode(show);
            base = season.episodes[metadataId] ??= new MarkerEpisodeNode(season);
        }

        if (moved) {
            Log.verbose(`Item ${metadataId} moved from section ${cached.section_id} to ${location.section_id}, updating cache.`);
            for (const markerId of this.#removeBaseItemNode(metadataId, cached)?.markers ?? []) {
                const marker = this.#allMarkers[markerId];
                marker.section_id = location.section_id;
                marker.show_id = location.show_id;
                marker.season_id = location.season_id;
                base.add(marker);
                base.markers.push(markerId);
            }
        }

        if (!cached || moved) {
            this.#allBaseItems.set(metadataId,
                { section_id : location.section_id, show_id : location.show_id, season_id : location.season_id });
        }

        return base;
    }

    /**
     * Remove the given movie/episode from the hierarchy, along with any show/season that no longer has any episodes.
     * @param {number} metadataId
     * @param {BaseItemLocation} location
     * @returns {BaseItemNode|undefined} The removed node. */
    #removeBaseItemNode(metadataId, location) {
        const section = this.#markerHierarchy[location.section_id];
        /** @type {BaseItemNode} */
        let base;
        if (location.show_id === -1) {
            base = section?.items[metadataId];
            if (base) {
                delete section.items[metadataId];
            }
        } else {
            /** @type {MarkerShowNode} */
            const show = section?.items[location.show_id];
            const season = show?.seasons[location.season_id];
            base = season?.episodes[metadataId];
            if (base) {
                delete season.episodes[metadataId];
                if (Object.keys(season.episodes).length === 0) {
                    delete show.seasons[location.season_id];
                    if (Object.keys(show.seasons).length === 0) {
                        delete section.items[location.show_id];
                    }
                }
            }
        }

        base?.detach();
        return base;
    }

    /**
     * Query to retrieve all episodes in the database along with their associated tags (if any).
     * One thing to note is that we join _all_ tags for an episode, not just markers. While
     * seemingly excessive, it's significantly faster than doing an outer join on a temporary
     * taggings table that's been filtered to only include markers. */
    static #episodeMarkerQueryBase = `
SELECT
    marker.id AS id,
    marker.text AS marker_type,
    marker.time_offset AS start,
    marker.end_time_offset AS end,
    base.id AS parent_id,
    season.id AS season_id,
    season.parent_id AS show_id,
    marker.tag_id AS tag_id,
    base.library_section_id AS section_id
FROM metadata_items base
    INNER JOIN metadata_items season ON base.parent_id=season.id
    LEFT JOIN taggings marker ON base.id=marker.metadata_item_id
WHERE base.metadata_type=4
    `;

    /** Query to grab all intro/credits markers on the server. */
    static #markerOnlyQuery = `
SELECT
    id,
    text AS marker_type,
    time_offset AS start,
    end_time_offset AS end,
    metadata_item_id AS parent_id
FROM taggings
WHERE tag_id=?;`;

    /** Query to grab episodes and movies from the database. For episodes, also include season/show id (replaced with -1 for movies) */
    static #mediaQueryBase = `
SELECT
    base.id AS id,
    (CASE WHEN season.id IS NULL THEN -1 ELSE season.id END) AS season_id,
    (CASE WHEN season.id IS NULL THEN -1 ELSE season.parent_id END) AS show_id,
    base.library_section_id AS section_id
FROM metadata_items base
    LEFT JOIN metadata_items season ON base.parent_id=season.id
WHERE (base.metadata_type=1 OR base.metadata_type=4)`;

    /** Query to grab all episodes and movies from the database. */
    static #mediaOnlyQuery = MarkerCacheManager.#mediaQueryBase + ';';

    /** Query to grab all episodes and movies in a single library section. */
    static #sectionMediaQuery = MarkerCacheManager.#mediaQueryBase + `
AND base.library_section_id=?;`;

    /** Query to grab all intro/credits markers in a single library section. */
    static #sectionMarkerQuery = `
SELECT
    taggings.id AS id,
    taggings.text AS marker_type,
    taggings.time_offset AS start,
    taggings.end_time_offset AS end,
    taggings.metadata_item_id AS parent_id
FROM taggings
    INNER JOIN metadata_items base ON taggings.metadata_item_id=base.id
WHERE taggings.tag_id=? AND base.library_section_id=?;`;

    /** Query to grab aggregates of all items and markers on the server that change when they're added/changed/deleted. */
    static #globalStampQuery = `
SELECT
    IFNULL((SELECT MAX(changed_at) FROM metadata_items), 0) AS changed_at,
    IFNULL((SELECT MAX(id) FROM taggings WHERE tag_id=?), 0) AS marker_max,
    (SELECT COUNT(*) FROM taggings WHERE tag_id=?) AS marker_count;`;

    /**
     * Query to grab aggregates that change when items are added to, moved into, or removed from a library section,
     * along with the global aggregates. All of these are covered by indexes, so they're much cheaper than reading
     * everything in the section. */
    static #sectionStampQuery = `
SELECT
    COUNT(*) AS item_count,
    IFNULL(MAX(id), 0) AS item_max,
    IFNULL((SELECT MAX(changed_at) FROM metadata_items), 0) AS changed_at,
    IFNULL((SELECT MAX(id) FROM taggings WHERE tag_id=?), 0) AS marker_max,
    (SELECT COUNT(*) FROM taggings WHERE tag_id=?) AS marker_count
FROM metadata_items
WHERE library_section_id=? AND (metadata_type=1 OR metadata_type=4);`;

    /** Query to grab the ids of all markers added after the given marker id. */
    static #newMarkersQuery = `
SELECT id FROM taggings WHERE tag_id=? AND id>?;`;

    static #markerQuerySort = `
ORDER BY base.id ASC;`;

    static #showMarkerQuery = MarkerCacheManager.#episodeMarkerQueryBase + `
AND season.parent_id=?
` + MarkerCacheManager.#markerQuerySort;

    static #seasonMarkerQuery = MarkerCacheManager.#episodeMarkerQueryBase + `
AND season.id=?
` + MarkerCacheManager.#markerQuerySort;

}

export { MarkerCacheManager, Instance as MarkerCache };
