// External dependencies
import { existsSync, mkdirSync } from 'fs';
import { join as joinPath } from 'path';

// Client/Server shared dependencies
import { EpisodeData, MarkerData, MovieData } from '../Shared/PlexTypes.js';
import { ContextualLog } from '../Shared/ConsoleLog.js';

// Server dependencies/typedefs
import { ExtraData, MetadataType, PlexQueries } from './PlexQueryManager.js';
import { MarkerEnum, MarkerType } from '../Shared/MarkerType.js';
import { ServerEventHandler, ServerEvents } from './ServerEvents.js';
import { Config } from './Config/MarkerEditorConfig.js';
import { DetachedSession } from './DetachedSession.js';
import { MarkerCache } from './MarkerCacheManager.js';
import MarkerEditCache from './MarkerEditCache.js';
import ServerError from './ServerError.js';
import SqliteDatabase from './SqliteDatabase.js';
import TransactionBuilder from './TransactionBuilder.js';

/** @typedef {!import('../Shared/PlexTypes').MarkerAction} MarkerAction */
/** @typedef {!import('../Shared/PlexTypes').OldMarkerTimings} OldMarkerTimings */
/** @typedef {!import('../Shared/PlexTypes').PurgeMovieSection} PurgeMovieSection */
/** @typedef {!import('../Shared/PlexTypes').PurgeSection} PurgeSection */
/** @typedef {!import('../Shared/PlexTypes').PurgeShowSection} PurgeShowSection */
/** @typedef {!import('../Shared/PlexTypes').PurgeShow} PurgeShow */
/** @typedef {!import('./SqliteDatabase').DbArrayParameters} DbArrayParameters */
/** @typedef {!import('./SqliteDatabase').DbDictParameters} DbDictParameters */
/** @typedef {!import('./PlexQueryManager').MultipleMarkerQuery} MultipleMarkerQuery */
/** @typedef {!import('./PlexQueryManager').RawMarkerData} RawMarkerData */


const Log = ContextualLog.Create('MarkerBackup');

/*
Backup table V1:

| COLUMN       | TYPE         | DESCRIPTION                                                                       |
+--------------+--------------+-----------------------------------------------------------------------------------+
| id           | INT NOT NULL | Autoincrement primary key                                                         |
+ -------------|--------------+-----------------------------------------------------------------------------------+
| op           | INT NOT NULL | The operation type, see MarkerOp above.                                           |
+--------------|--------------+-----------------------------------------------------------------------------------+
| marker_id    | INT NOT NULL | The id of the modified marker.                                                    |
+--------------|--------------+-----------------------------------------------------------------------------------+
| episode_id   | INT NOT NULL | The metadata id of the episode the marker is attached to                          |
+--------------|--------------+-----------------------------------------------------------------------------------+
| season_id    | INT NOT NULL | The metadata id of the season the marker is attached to                           |
+--------------|--------------+-----------------------------------------------------------------------------------+
| show_id      | INT NOT NULL | The metadata id of the show the marker is attached to                             |
+--------------|--------------+-----------------------------------------------------------------------------------+
| start        | INT NOT NULL | The start time of the marker                                                      |
+--------------|--------------+-----------------------------------------------------------------------------------+
| end          | INT NOT NULL | The end time of the marker                                                        |
+--------------|--------------+-----------------------------------------------------------------------------------+
| old_start    | INT          | MarkerOp.Edit only - the previous start time of the marker                        |
+--------------|--------------+-----------------------------------------------------------------------------------+
| old_end      | INT          | MarkerOp.Edit only - the previous end time of the marker                          |
+--------------|--------------+-----------------------------------------------------------------------------------+
| modified_at  | VARCHAR(255) | The date the marker was last edited, if any.                                      |
+--------------|--------------+-----------------------------------------------------------------------------------+
| created_at   | DATETIME     | The date the marker was added to the Plex database. Also follows the thumb_url    |
|              |              | schema of appending a '*' if the marker was not created by Plex.                  |
+--------------|--------------+-----------------------------------------------------------------------------------+
| recorded_at  | DATETIME     | The date the marker was added to this backup table.                               |
+--------------|--------------+-----------------------------------------------------------------------------------+
| extra_data   | VARCHAR(255) | The extra data field from the Plex database (see ExtraData)                       |
+--------------|--------------+-----------------------------------------------------------------------------------+
| section_uuid | VARCHAR(255) | The unique identifier for the library section this marker belongs to, aiming to   |
|              |              | avoid confusion if the same backup database is used for multiple Plex databases.  |
+--------------|--------------+-----------------------------------------------------------------------------------+
| restores_id  | INT          | MarkerOp.Restore only - the marker_id that this marker restored                   |
+--------------|--------------+-----------------------------------------------------------------------------------+
| restored_id  | INT          | If this marker was deleted by Plex and restored by the user, this is the marker   |
|              |              | id of the new marker created to replace this one.                                 |
+--------------|--------------+-----------------------------------------------------------------------------------+

Indexes:
* episode_id, season_id, show_id, section_uuid -> grouping options that may be common (find lost markers
  at the episode/season/show/section level).
* restored_id, marker_id -> potentially useful if we're making a bunch of chained calls to find a trail of deletes/restores.
*/

/*
Backup table V2 additions:

| COLUMN     | TYPE | DESCRIPTION                                       |
+------------+------+---------------------------------------------------+
| section_id | INT  | The library section id this marker is attached to |
+------------+------+---------------------------------------------------+

Indexes:
* section_id

While the section id isn't a wholly unique identifier if multiple servers are using the
same database, it's still convenient to have in the context of a single server's actions.
*/

/*
Backup table V3 additions:

| COLUMN       | TYPE         | DESCRIPTION                                       |
+--------------+--------------+---------------------------------------------------+
| episode_guid | VARCHAR(255) | The library section id this marker is attached to |
+--------------+--------------+---------------------------------------------------+

In the following scenario, we can lose track of marker adds/edits:
  1. An episode is added.
  2. A marker for the episode is added/edited.
  3. The episode is deleted.
  4. The episode is added again.

In this case, the metadata id is not enough.
*/

/*
Backup table V4 additions:

| COLUMN       | TYPE         | DESCRIPTION                                                                     |
+--------------+--------------+---------------------------------------------------------------------------------+
| modified_at  | INTEGER      | Was DATETIME, but Plex this to an epoch time in late 2022, so mirror that       |
+--------------+--------------+---------------------------------------------------------------------------------+
| created_at   | INTEGER      | Was DATETIME, but Plex this to an epoch time in late 2022, so mirror that       |
+--------------+--------------+---------------------------------------------------------------------------------+
| recorded_at  | INTEGER      | Was DATETIME, but Plex this to an epoch time in late 2022, so mirror that       |
+--------------|--------------|---------------------------------------------------------------------------------+
| marker_type  | VARCHAR(255) | The type of marker (e.g. 'intro' or 'credits')                                  |
+--------------+--------------+---------------------------------------------------------------------------------+
| final        | INTEGER      | 1/0. Whether this is the final marker. Only applicable if marker_type='credits' |
+--------------+--------------+---------------------------------------------------------------------------------+
| user_created | INTEGER      | 1/0. Whether this marker was created by the user.                               |
+--------------+--------------+---------------------------------------------------------------------------------+

Indexes:
* marker_type

PMS 1.31.0.6654 introduced credits detection, and along with it a new marker type,
'credits'. Add the two fields above to capture this new information.
*/

/*
Backup table V5 modifications:

| OLD COLUMN   | NEW COLUMN  | DESCRIPTION                                              |
+--------------+-------------+----------------------------------------------------------+
| episode_id   | parent_id   | Rename the column to be more agnostic for movie markers. |
+--------------+-------------+----------------------------------------------------------+
| episode_guid | parent_guid | See above.                                               |
+--------------+-------------+----------------------------------------------------------+

With the introduction of credit markers, there's a more compelling reason to allow movies
to also be marked. The schema itself is still okay, but rename some columns so episodes
aren't explicitly referenced.
*/

/*
Backup table V6 modifications:

Schema remains the same, but this version will set the modified_at date to NULL for markers
that have been added but not edited, (i.e. created_at equals modified_at). This is done to
create a standard where a null modified_at means the marker has never been modified after it
was initially added.

In addition to the above, do the following:
* Remove the hack in the Plex database that commandeers the thumb_url column to contain
  information about whether a marker has been edited, and whether the marker is user created.
  Rely solely on this backup database, as it should contain the same information.
* Permanently enable the backup database. It was optional in the beginning more as a safeguard
  to ensure it could be disabled in case it caused issues, but it's since been proven to be
  reliable, and there aren't really any downsides to having it enabled.
*/

/*
Backup table V7 modifications:

Commercial markers set extra_data to null, so allow our backup database to store null as well.

/**
 * The accepted operation types
 * @enum */
const MarkerOp = {
    /** The user added a marker. */
    Add : 1,
    /** The user edited a marker. */
    Edit : 2,
    /** The user deleted a marker. */
    Delete : 3,
    /** Restoring a previous marker that exists in the table. */
    Restore : 4
};

/* eslint-disable indent */ /* eslint-disable no-useless-concat */
/** The main table. See above for details.
 *  WARNING: Indentation is copied as-is into the database, so if any spacing changes,
 *  it might break database updates that adjust the schema. */
const ActionsTable = `
CREATE TABLE IF NOT EXISTS actions (
    id           INTEGER      PRIMARY KEY AUTOINCREMENT,
    op           INTEGER      NOT NULL,
    marker_id    INTEGER      NOT NULL,
    parent_id    INTEGER      NOT NULL,` /* V5: episode_id -> parent_id */ + `
    season_id    INTEGER      NOT NULL,` /* V5: -1 indicates a movie marker */ + `
    show_id      INTEGER      NOT NULL,` /* V5: -1 indicates a movie marker */ + `
    start        INTEGER      NOT NULL,
    end          INTEGER      NOT NULL,
    old_start    INTEGER,
    old_end      INTEGER,
    modified_at  INTEGER      DEFAULT NULL,` /* V4 -> VARCHAR to INTEGER */ + `
    created_at   INTEGER      NOT NULL,` /* V4 -> DATETIME to INTEGER */+ `
    recorded_at  INTEGER      DEFAULT (strftime('%s','now')),` /* V4 -> DATETIME to INTEGER */ + `
    extra_data   VARCHAR(255),` /* V7 -> Allow NULL for ad markers. */ + `
    section_uuid VARCHAR(255) NOT NULL,
    restores_id  INTEGER,
    restored_id  INTEGER,` +
    /* V2 */`
    section_id   INTEGER      NOT NULL DEFAULT -1,` +
    /* V3 */`
    parent_guid  VARCHAR(255) DEFAULT NULL,` /* V5: episode_guid -> parent_guid */ +
    /* V4 */`
    marker_type  VARCHAR(255) DEFAULT 'intro',
    final        INTEGER      DEFAULT 0,
    user_created INTEGER      DEFAULT 0
);
`;
/* eslint-enable*/

/**
 * A map of purged markers
 * @typedef {{ [sectionId: number] : PurgeSection }} PurgeMap
 */

/** The current table schema version. */
const CurrentSchemaVersion = 7;

/** Single-row table that indicates the current version of the actions table. */
const CheckVersionTable = `
CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER
);
INSERT INTO schema_version (version) SELECT ${CurrentSchemaVersion} WHERE NOT EXISTS (SELECT * FROM schema_version);
`;


/** "Create index if not exists"
 * @type {(indexName: string, columnName: string) => string} */
const ciine = (indexName, columnName) => `CREATE INDEX IF NOT EXISTS idx_actions_${indexName} ON actions(${columnName})`;

/** The list of CREATE INDEX statements to execute after creating the Actions table. */
const CreateIndexes = `
${ciine('uuid', 'section_uuid')};
${ciine('eid', 'parent_id')};
${ciine('seasonid', 'season_id')};
${ciine('showid', 'show_id')};
${ciine('mid', 'marker_id')};
${ciine('resid', 'restored_id')};
${ciine('sectionid', 'section_id')};
${ciine('markertype', 'marker_type')};
`;

// Queries to execute when upgrading from SchemaUpgrades[version] to SchemaUpgrades[version + 1]
const SchemaUpgrades = [
    // New database. Create the full table and its indexes. (and drop the existing actions table as a precaution)
    // Set version to current version, as a new database starts with the latest schema version.
    `DROP TABLE IF EXISTS actions;
    ${ActionsTable} ${CheckVersionTable} ${CreateIndexes}
    UPDATE schema_version SET version=${CurrentSchemaVersion};`,

    // 1 -> 2: Add the section_id column and create an index for it
    // We don't want it to be null, but don't know the right value right now, so default to -1,
    // which will indicate it needs an upgrade.
    `ALTER TABLE actions ADD COLUMN section_id INTEGER NOT NULL DEFAULT -1;
    ${ciine('sectionid', 'section_id')};
    UPDATE schema_version SET version=2;`,

    // 2 -> 3: Add episode_guid column
    `ALTER TABLE actions ADD COLUMN episode_guid VARCHAR(255) DEFAULT NULL;
    UPDATE schema_version SET version=3;`,

    // 3 -> 4:
    // * Add marker_type, final for Credits support
    // * Add user_created to avoid timestamp hacks (and properly transfer status)
    // * Move to epoch timestamps.
    /* eslint-disable max-len */
    `ALTER TABLE actions ADD COLUMN marker_type  VARCHAR(255) DEFAULT 'intro';
    ALTER TABLE actions ADD COLUMN final        INTEGER      DEFAULT 0;
    ALTER TABLE actions ADD COLUMN user_created INTEGER      DEFAULT 0;
	UPDATE actions SET user_created=1 WHERE substr(modified_at, length(modified_at))='*';
    ${ciine('markertype', 'marker_type')};
    PRAGMA writable_schema = TRUE;
    UPDATE sqlite_schema SET sql = replace(replace(replace(sql, 'modified_at  VARCHAR(255)', 'modified_at  INTEGER'), 'DATETIME', 'INTEGER'), 'CURRENT_TIMESTAMP', '(strftime(''%s'', ''now''))') WHERE name='actions' AND type='table';
    PRAGMA writable_schema = RESET;
    UPDATE actions SET modified_at = iif(typeof(modified_at) in ('datetime', 'text'), CAST(strftime('%s', modified_at) as INTEGER), modified_at);
    UPDATE actions SET created_at  = iif(typeof(created_at)  in ('datetime', 'text'), CAST(strftime('%s', created_at)  as INTEGER), created_at );
    UPDATE actions SET recorded_at = iif(typeof(recorded_at) in ('datetime', 'text'), CAST(strftime('%s', recorded_at) as INTEGER), recorded_at);
    UPDATE schema_version SET version=4;`,
    /* eslint-enable */

    // 4 -> 5:
    // Movie support. No major changes, but rename episode_id/guid to parent_id/guid so it more generically
    // refers to the marker's owner (either an episode or a movie)
    `ALTER TABLE actions RENAME COLUMN episode_id TO parent_id;
     ALTER TABLE actions RENAME COLUMN episode_guid TO parent_guid;
     UPDATE schema_version SET version=5;`,

    // 5 -> 6:
    // Set modified_at to null if it equals added_at to indicate that there haven't been any additional
    // edits after the initial add.
    `UPDATE actions SET modified_at = NULL where modified_at=created_at;
    UPDATE schema_version SET version=6;`,

    // 6 -> 7:
    // Allows extra_data to be null for ad markers
    /* eslint-disable max-len */
    `PRAGMA writable_schema = TRUE;
    UPDATE sqlite_schema SET sql = replace(sql, 'extra_data   VARCHAR(255) NOT NULL', 'extra_data   VARCHAR(255)') WHERE name='actions' AND type='table';
    PRAGMA writable_schema = RESET;
    UPDATE schema_version SET version=7;`,
    /* eslint-enable */
];

/**
 * Singleton backup manager instance
 * @type {MarkerBackupManager}
 * @readonly */ // Externally readonly
let Instance;

ServerEventHandler.on(ServerEvents.RebuildPurgedCache, (resolve) => {
    Instance?.reinitialize();
    resolve();
});

/**
 * The MarkerRecorder class handles interactions with a database that keeps track of all the user's marker actions.
 *
 * The main motivation behind this class is Plex's behavior of wiping out markers on analysis (even its own previous
 * markers, which it restores as new markers). This database of recorded actions can be used to help determine what
 * user-modified markers no longer exist, and restore them in the Plex database.
 *
 * [Maybe] TODO: Add a different view to the main page that shows recently added episodes, and allow drilling down
 * into its season to detect whether any markers were lost, and give the user the option to recover them.
 *
 * TODO: Also report deleted markers that have returned.
 *       1. Get list of deletes that aren't user created
 *       2. Get list of all available markers
 *       3. Iterate - if timestamps exactly match, report it.
 */
class MarkerBackupManager {
    /** @type {SqliteDatabase} */
    #actions;

    /** Unique identifiers for the library sections of the existing database.
     * Used to properly map a marker action to the right library, regardless of the underlying database used.
     * @type {{[sectionId: number]: string}} */
    #uuids = {};

    /** @type {PurgeMap} */
    #purgeCache = null;
    /** The marker cache's lastChangeId() when we last looked for purges in all sections. */
    #purgesBuiltAt = 0;
    /** The marker cache's sectionChangeId() when we last looked for purges in a single section.
     * @type {Map<number, number>} */
    #sectionPurgesBuiltAt = new Map();
    /** @type {{[sectionId: number]: number}} */
    #sectionTypes = {};

    /** @type {((callback: Function) => void)[]} */
    #schemaUpgradeCallbacks = [
        async () => { },
        this.#updateSectionIdAfterUpgrade.bind(this),
        async () => { }, // addEpisodeGuidAfterUpgrade, but we do it outside the main update process
        // New columns have default values that are guaranteed to be correct,
        // but we need to update our hacked thumb_urls in the main database.
        this.#checkBadThumbUrls.bind(this),
        async () => { }, // 4 -> 5. Just renaming columns, nothing else to do.
        PlexQueries.removeThumbUrlHack.bind(PlexQueries), // 5 -> 6. Remove Plex DB hack that commandeers thumb_url.
        async () => { }, // 6 -> 7. Just allowing a column to be null. No followup needed.
    ];

    /**
     * Create a new MarkerBackupManager instance. This should always be used
     * opposed to creating a new MarkerBackupManager directly.
     * @param {string} dataRoot The root of this project, to determine where the backup database is. */
    static CreateInstance(dataRoot) {
        if (Instance) {
            Log.warn(`Backup manager already initialized, we shouldn't be trying to do this again!`);
            MarkerBackupManager.Close();
        }

        Log.info('Initializing marker backup database...');
        /** @type {{id: number, uuid: string, section_type: number}[]} */
        let sections;
        try {
            sections = PlexQueries.sectionUuids();
        } catch (err) {
            Log.error(`Unable to get existing library sections. Can't properly backup marker actions`);
            throw err;
        }

        /** @type { [sectionId: number]: number } */
        const sectionTypes = {};
        /** @type { [sectionId: number]: string } */
        const uuids = {};
        for (const section of sections) {
            uuids[section.id] = section.uuid;
            sectionTypes[section.id] = section.section_type;
        }

        const dbPath = joinPath(dataRoot, 'Backup');
        if (!existsSync(dbPath)) {
            Log.verbose('Backup path does not exist, creating it.');
            mkdirSync(dbPath);
        }

        const fullPath = joinPath(dbPath, 'markerActions.db');
        const dbExists = existsSync(fullPath);
        if (dbExists) {
            Log.tmi(`Backup database found, attempting to open...`);
        } else {
            Log.info(`No backup marker database found, creating it (${fullPath}).`);
        }

        try {
            const db = SqliteDatabase.OpenDatabase(fullPath, true /*allowCreate*/);
            Log.tmi('Opened database, checking schema');
            db.exec(CheckVersionTable);
            if (!dbExists) {
                db.exec(SchemaUpgrades[0]);
            }

            const row = db.get('SELECT version FROM schema_version;');
            const version = row ? row.version : 0;
            const manager = new MarkerBackupManager(uuids, sectionTypes, db);
            if (version !== CurrentSchemaVersion) {
                if (version !== 0) {
                    // Only log if this isn't a new database, i.e. version isn't 0.
                    Log.info(`Old database schema detected (${version}), attempting to upgrade.`);
                }

                manager.upgradeSchema(version);
            }

            // 2 -> 3 Add guids if necessary
            // TODO: Do something similar for 1 -> 2?
            manager.postUpgrade();

            // If a previous detached session was abandoned, we need MAX(actions.id) to bound the
            // recovery window. DetachedSession recorded the lower bound at boot.
            DetachedSession.finalizeRecovery(manager.latestActionId());

            // Initialize once all of our upgrade steps have completed.
            manager.initialize();

            Log.info(fullPath, 'Initialized backup database');
            Instance = manager;
            return manager;
        } catch (err) {
            Log.error('Unable to create/open backup database, exiting...');
            throw err;
        }
    }

    /** Clear out the singleton backup manager instance. */
    static Close() {
        Instance?.close();
        Instance = null;
    }

    /**
     * @param {{[sectionId: number]: string}} uuids A map of section ids to UUIDs to uniquely identify a section across severs.
     * @param {{[sectionId: number]: number}} sectionTypes A map of section ids to the type of library it is.
     *                                                     Used to differentiate hierarchies in the purge map.
     * @param {SqliteDatabase} actionsDatabase The connection to the backup database. */
    constructor(uuids, sectionTypes, actionsDatabase) {
        this.#uuids = uuids;
        this.#sectionTypes = sectionTypes;
        this.#actions = actionsDatabase;
    }

    initialize() {
        return this.#buildMarkerEditDataCache();
    }

    /**
     * Clear out and rebuild purged marker information. */
    reinitialize() {
        MarkerEditCache.clear();
        this.#buildMarkerEditDataCache();
        this.#purgeCache = null;
        if (Config.extendedMarkerStats()) {
            this.buildAllPurges();
        }
    }

    /**
     * Returns the set of action ids that represent incomplete detached actions,
     * i.e. actions that were performed during a detached session but haven't been applied yet.
     * @returns {Set<number>} */
    #incompleteDetachedActionIdSet() {
        const recoveryWindow = DetachedSession.recoveryWindow();
        if (!recoveryWindow) {
            return new Set();
        }

        const rows = this.#actions.all(`
SELECT MAX(id) AS id
FROM actions
WHERE id>? AND id<=? AND restored_id IS NULL
GROUP BY marker_id, section_uuid
ORDER BY id;`, [recoveryWindow.start, recoveryWindow.end]);

        return new Set(rows
            .map(row => row.id)
            .filter(id => Number.isInteger(id) && id > 0));
    }

    /**
     * @param {MarkerAction} action
     * @param {Set<number>} incompleteDetachedActionIds */
    #tagIncompleteDetachedAction(action, incompleteDetachedActionIds) {
        action.incompleteDetached = incompleteDetachedActionIds.has(action.id);
    }

    /** Closes the database connection. */
    close() {
        MarkerEditCache.clear();
        Log.verbose('Shutting down backup database connection...');
        try {
            this.#actions?.close();
            Log.verbose('Shut down backup database connection.');
        } catch (err) {
            Log.error('Backup marker database close failed', err.message);
        }
    }

    /**
     * Attempts to update the database to match the current schema.
     * @param {number} oldVersion The current schema version of the backup database. */
    upgradeSchema(oldVersion) {
        const nextVersion = oldVersion + 1;
        Log.info(`Upgrading from schema version ${oldVersion} to ${nextVersion}...`);
        this.#actions.exec(SchemaUpgrades[oldVersion]);
        this.#schemaUpgradeCallbacks[oldVersion]();
        if (nextVersion === CurrentSchemaVersion) {
            Log.info('Successfully upgraded database schema.');
            Log.info('Initialized backup database');
        } else {
            this.upgradeSchema(nextVersion);
        }
    }

    /**
     * Updates the backup database to set the correct section_id, which will be -1 if
     * the user performed any actions with the V1 database schema.
     * This should be a one-time operation (per server associated with this application). */
    #updateSectionIdAfterUpgrade() {
        Log.verbose('Setting section_id after upgrading schema.');

        const transaction = new TransactionBuilder(this.#actions);
        for (const [section, uuid] of Object.entries(this.#uuids)) {
            transaction.addStatement('UPDATE actions SET section_id=? WHERE section_uuid=?;', [+section, uuid]);
        }

        transaction.exec();
    }

    /**
     * V4 schema upgrade callback, updating our hacked thumb_url entries in the Plex database
     * to be epoch timestamps like everything else, also preserving the 'userCreated' flag. */
    #checkBadThumbUrls() {
        // The Plex DB manager shouldn't have to know about this, so interact
        // directly with the underlying database.
        const db = PlexQueries.database();

        // First, note which markers are user-created, as we need to switch from the '*' postfix to the negative number notation
        const modifiedMarkersQuery =
            `SELECT id, thumb_url FROM taggings WHERE length(thumb_url) > 0 AND tag_id=${PlexQueries.markerTagId()};`;
        const modifiedMarkers = db.all(modifiedMarkersQuery);
        const txn = new TransactionBuilder(db);
        for (const marker of modifiedMarkers) {
            const userCreated = marker.thumb_url.endsWith('*');
            const dateParam = userCreated ? marker.thumb_url.substring(0, marker.thumb_url.length - 1) : marker.thumb_url;
            let date = (new Date(dateParam).getTime() / 1000) * (userCreated ? -1 : 1);
            if (isNaN(date)) {
                // Did another instance already switch to epoch?
                const asEpoch = Math.abs(marker.thumb_url);
                if (isNaN(asEpoch)) {
                    // Bad data, reset to blank
                    date = '';
                } else {
                    const year = new Date(asEpoch * 1000).getFullYear();
                    if (year > 1990 && year < Date.now()) {
                        date = marker.thumb_url;
                    } else {
                        date = '';
                    }
                }
            }

            txn.addStatement(`UPDATE taggings SET thumb_url=? WHERE id=?`, [date, marker.id]);
        }

        txn.exec();
    }

    /**
     * Checks whether the given actions need to be updated to have the correct section id
     * @param {MarkerAction[]} actions The actions to inspect
     * @returns Whether section ids need to be updated */
    #verifySectionIds(actions) {
        if (actions.length <= 0 || actions[0].section_id !== -1) {
            return false;
        }

        // Remnants of schema 1 => 2 transition. The initial transition should have
        // properly updated the section_id for the current server, but this is possible
        // if the user has multiple servers that are using the same backup database.
        this.#updateSectionIdAfterUpgrade();
        return true;
    }

    /**
     * Check for one-time actions required after a schema upgrade.
     * Since the backup database supports multiple servers, we may need to run updates
     * outside of the immediate schema upgrade. */
    postUpgrade() {
        this.#addParentGuidAfterUpgrade();
    }

    /**
     * Check for relevant marker actions that don't have an episode guid set.
     * If relevant actions are found that we can't find a guid for, that means the episode is deleted
     * and can no longer be restored, so will be marked as ignored in the database. */
    #addParentGuidAfterUpgrade() {
        const allActionsQuery = this.#allActionsQuery(true);
        /** @type {MarkerAction[]} */
        const allActions = this.#actions.all(allActionsQuery.query, allActionsQuery.parameters);
        if (!allActions || allActions.length === 0) {
            Log.verbose('No active actions missing episode guid.');
            return;
        }

        /** @type {{ [sectionId: number]: MarkerAction[] }} */
        const bySection = {};
        for (const action of allActions) {
            (bySection[action.section_id] ??= []).push(action);
        }

        Log.info('Found marker actions without an episode guid. Attempting to match them now.');
        const transaction = new TransactionBuilder(this.#actions);
        for (const [sectionId, actions] of Object.entries(bySection)) {
            const items = PlexQueries.baseGuidsForSection(parseInt(sectionId));
            for (const action of actions) {
                const guid = items[action.parent_id];
                if (!guid) {
                    Log.warn(`Unable to find matching guid for metadata item ${action.parent_id}, ` +
                        `marking it as ignored as it cannot be restored.`);
                    transaction.addStatement(
                        'UPDATE actions SET restored_id=-1 WHERE marker_id=? AND section_uuid=?',
                        [action.marker_id, this.#uuids[sectionId]]);
                    continue;
                }

                const parameters = [guid, action.marker_id, action.marker_id, this.#uuids[sectionId]];
                transaction.addStatement(
                    'UPDATE actions SET parent_guid=? WHERE (marker_id=? OR restored_id=?) AND section_uuid=?',
                    parameters);
            }
        }

        Log.info(`Running ${transaction.statementCount()} queries to update guids.`);
        transaction.exec();
    }

    /**
     * Core method that inserts a record into the backup database.
     * @param {TransactionBuilder} transaction
     * @param {number} markerOp
     * @param {MarkerData} marker
     * @param {{start: number|null, end: number|null}?} oldTimings
     * @param {MarkerAction?} restoresAction */
    #recordOp(transaction, markerOp, marker, oldTimings=null, restoresAction=null) {
        let modifiedAt;
        let createdAt;
        let modifiedAtValue = '$modifiedAt';
        let createdAtValue = '$createdAt';
        oldTimings ||= { start : null, end : null };
        const nowTime = `(strftime('%s', 'now'))`;
        switch (markerOp) {
            case MarkerOp.Add:
                modifiedAt = null;
                createdAtValue = nowTime;
                break;
            case MarkerOp.Edit:
            case MarkerOp.Delete:
                modifiedAtValue = nowTime;
                createdAt = marker.createDate;
                break;
            case MarkerOp.Restore:
                modifiedAt = restoresAction?.modified_at || null;
                createdAt = marker.createDate;
                break;
            default:
                throw new ServerError(`Unknown marker backup operation (${markerOp}), cannot back up action.`, 500);
        }

        // Update our timestamp cache
        switch (markerOp) {
            case MarkerOp.Add:
                MarkerEditCache.addMarker(marker.id, { userCreated : true, modifiedAt : null });
                MarkerEditCache.updateInPlace(marker);
                break;
            case MarkerOp.Edit:
                // Can theoretically be different than what we put in the database, but
                // it will differ by several milliseconds in the worst case, which is fine.
                MarkerEditCache.updateMarker(marker.id, Math.floor(Date.now() / 1000));
                MarkerEditCache.updateInPlace(marker);
                break;
            case MarkerOp.Delete:
                MarkerEditCache.deleteMarker(marker.id);
                break;
            case MarkerOp.Restore: {
                // We'll throw if this assert fails, but the log can be helpful.
                Log.assert(restoresAction, `recordOp - restoresAction should not be null for MarkerOp.Restore`);
                MarkerEditCache.addMarker(marker.id,
                    { userCreated : restoresAction.user_created, modifiedAt : restoresAction.modified_at });

                // Note: this doesn't do anything right now, since the caller deals with raw markers, so this
                // marker is just a copy that is discarded.
                MarkerEditCache.updateInPlace(marker);
                break;
            }
        }

        const query = `INSERT INTO actions (
op, marker_id, parent_id, season_id, show_id, section_id, start, end, old_start, old_end, modified_at, created_at,
extra_data, section_uuid, restores_id, parent_guid, marker_type, final, user_created) VALUES (
$op, $id, $pid, $seasonId, $showId, $sectionId, $start, $end, $oldStart, $oldEnd, ${modifiedAtValue}, ${createdAtValue},
$extraData, $sectionUUID, $restoresId, $parentGuid, $markerType, $final, $userCreated);`;

        /** @type {DbDictParameters} */
        const parameters = {
            op : markerOp,
            id : marker.id,
            pid : marker.parentId,
            seasonId : marker.seasonId,
            showId : marker.showId,
            sectionId : marker.sectionId,
            start : marker.start,
            end : marker.end,
            oldStart : oldTimings.start,
            oldEnd : oldTimings.end,
            extraData : ExtraData.get(marker.markerType, marker.isFinal),
            sectionUUID : this.#uuids[marker.sectionId],
            restoresId : restoresAction?.marker_id ?? null,
            parentGuid : marker.parentGuid,
            markerType : marker.markerType,
            final : marker.isFinal ? 1 : 0,
            userCreated : marker.createdByUser,
        };

        if (modifiedAtValue === '$modifiedAt') {
            parameters.modifiedAt = modifiedAt;
        }

        if (createdAtValue === '$createdAt') {
            parameters.createdAt = createdAt;
        }

        transaction.addStatement(query, parameters);
    }

    /**
     * Records a marker that was added to the Plex database.
     * @param {MarkerData[]} markers */
    recordAdds(markers) {
        const transaction = new TransactionBuilder(this.#actions);
        for (const marker of markers) {
            if (!this.#ensureSection(marker.sectionId)) {
                Log.error(marker.sectionId, 'Unable to record added marker - unexpected section id');
                continue;
            }

            this.#recordOp(transaction, MarkerOp.Add, marker);
        }

        if (transaction.empty()) {
            return;
        }

        try {
            transaction.exec();
            Log.verbose(`${transaction.statementCount()} marker add(s) added to backup.`);
        } catch (err) {
            Log.error(err.message, 'Unable to record added marker');
        }
    }

    /**
     * Records a marker that was edited in the Plex database.
     * @param {MarkerData[]} markers
     * @param {OldMarkerTimings} oldMarkerTimings */
    recordEdits(markers, oldMarkerTimings) {
        const transaction = new TransactionBuilder(this.#actions);
        for (const marker of markers) {
            if (!this.#ensureSection(marker.sectionId)) {
                Log.error(marker.sectionId, 'Unable to record edited marker - unexpected section id');
                continue;
            }

            const oldTimings = oldMarkerTimings[marker.id];
            if (!oldTimings) {
                Log.error(marker.id, 'Unable to record edited marker - marker id not in old timings map');
                continue;
            }

            this.#recordOp(transaction, MarkerOp.Edit, marker, oldTimings);
        }

        if (transaction.empty()) {
            return;
        }

        try {
            transaction.exec();
            Log.verbose(`Backed up ${transaction.statementCount()} marker edit(s).`);
        } catch (err) {
            Log.error(err.message, 'Unable to record edited marker');
        }
    }

    /**
     * Records a marker that was deleted from the Plex database.
     * @param {MarkerData[]} markers */
    recordDeletes(markers) {
        const transaction = new TransactionBuilder(this.#actions);
        for (const marker of markers) {
            if (!this.#ensureSection(marker.sectionId)) {
                Log.error(marker.sectionId, 'Unable to record deleted marker - unexpected section id');
                continue;
            }

            this.#recordOp(transaction, MarkerOp.Delete, marker);
        }

        if (transaction.empty()) {
            return;
        }

        try {
            transaction.exec();
            Log.verbose(`${transaction.statementCount()} marker delete(s) added to backup.`);
        } catch (err) {
            Log.error(err.message, 'Unable to record deleted markers');
        }
    }

    /**
     * Records a restore operation in the database.
     * @param {{marker : RawMarkerData, oldAction : MarkerAction}[]} restores The markers to record
     * @param {number} sectionId The id of the section this marker belongs to. */
    recordRestores(restores, sectionId) {
        const transaction = new TransactionBuilder(this.#actions);

        for (const restore of restores) {
            const marker = new MarkerData(restore.marker);
            this.#recordOp(transaction, MarkerOp.Restore, marker, null /*oldTimings*/, restore.oldAction);
            MarkerEditCache.updateInPlaceRaw(restore.marker);

            const updateQuery = 'UPDATE actions SET restored_id=? WHERE marker_id=? AND section_uuid=?;\n';
            const updateParameters = [restore.marker.id, restore.oldAction.marker_id, this.#uuids[sectionId]];
            transaction.addStatement(updateQuery, updateParameters);
        }

        try {
            transaction.exec();
        } catch (err) {
            // Swallow the error, though we should probably actually do something about this.
            Log.error(err.message, 'Unable to record restoration of marker');
        }
    }

    /**
     * Return whether the given library section exists. Libraries created after we started aren't
     * in our initial section maps, so look for unknown sections in the Plex database.
     * @param {number} sectionId */
    #ensureSection(sectionId) {
        if (sectionId in this.#uuids) {
            return true;
        }

        const section = PlexQueries.sectionUuids().find(s => s.id === Number(sectionId));
        if (!section) {
            return false;
        }

        Log.info(`Found new library section ${section.id} (${section.uuid}).`);
        this.#uuids[section.id] = section.uuid;
        this.#sectionTypes[section.id] = section.section_type;
        return true;
    }

    /**
     * Retrieve the latest action id in the backup database.
     * @returns {number} */
    latestActionId() {
        const row = this.#actions.get('SELECT MAX(id) AS id FROM actions;');
        return row?.id || 0;
    }

    /**
     * Build a query fragment that scopes to this server's known section UUIDs.
     * @returns {{ clause: string, parameters: DbArrayParameters }} */
    #sectionUuidQuery() {
        const uuids = Object.values(this.#uuids);
        if (uuids.length === 0) {
            return {
                clause : '(1=0)',
                parameters : [],
            };
        }

        return {
            clause : `(${uuids.map(() => 'section_uuid=?').join(' OR ')})`,
            parameters : uuids,
        };
    }

    /**
     * Write a consistent copy of the backup database to the given path. Used to snapshot backup
     * state at the start of a detached session, so discarding can fully roll it back. The backup
     * database is small, so a synchronous VACUUM INTO is fine here.
     * @param {string} destinationPath */
    snapshotTo(destinationPath) {
        this.#actions.run('VACUUM INTO ?;', [destinationPath]);
    }

    /**
     * Replace this server's backup actions with the ones from the given snapshot (see snapshotTo).
     *
     * This is a full rollback, as opposed to clearActionsSince, which can only remove new rows. Several
     * operations modify existing rows in place (e.g. restoring or ignoring purged markers sets restored_id
     * on the original rows, and deleting all markers in a section removes pre-session history), and
     * those can only be undone by going back to the snapshot.
     * @param {string} snapshotPath */
    restoreFromSnapshot(snapshotPath) {
        const uuidQuery = this.#sectionUuidQuery();
        this.#actions.run(`ATTACH DATABASE ? AS snapshot;`, [snapshotPath]);
        try {
            this.#actions.exec('BEGIN IMMEDIATE TRANSACTION;');
            try {
                this.#actions.run(`DELETE FROM main.actions WHERE ${uuidQuery.clause};`, uuidQuery.parameters);
                this.#actions.run(
                    `INSERT INTO main.actions SELECT * FROM snapshot.actions WHERE ${uuidQuery.clause};`, uuidQuery.parameters);
                this.#actions.exec('COMMIT TRANSACTION;');
            } catch (err) {
                this.#actions.rollbackIfActive();
                throw err;
            }
        } finally {
            this.#actions.exec('DETACH DATABASE snapshot;');
        }

        // In-memory caches derived from the actions table are rebuilt when the server reloads.
    }

    /**
     * Delete backup actions recorded after the given checkpoint for this server's sections.
     * Fallback for detached sessions that don't have a backup snapshot (i.e. sessions started
     * by an older version), as it can't undo in-place modifications to older rows.
     * @param {number} checkpointActionId */
    clearActionsSince(checkpointActionId) {
        if (isNaN(checkpointActionId) || checkpointActionId < 0) {
            throw new ServerError(`Invalid checkpoint id ${checkpointActionId}`, 400);
        }

        const uuidQuery = this.#sectionUuidQuery();
        this.#actions.run(
            `DELETE FROM actions WHERE id>? AND ${uuidQuery.clause};`,
            [checkpointActionId, ...uuidQuery.parameters]);
    }

    /**
     * Delete every in-session backup action targeting the given marker id. Used by detached undo
     * to collapse stacked operations (e.g. add+edit) on a single marker back to "no session change".
     * @param {number} markerId
     * @param {number} sectionId
     * @param {number} checkpointActionId */
    clearSessionActionsForMarker(markerId, sectionId, checkpointActionId) {
        if (isNaN(checkpointActionId) || checkpointActionId < 0) {
            throw new ServerError(`Invalid checkpoint id ${checkpointActionId}`, 400);
        }

        const sectionUuid = this.#uuids[sectionId];
        if (!sectionUuid) {
            return;
        }

        this.#actions.run(
            `DELETE FROM actions WHERE marker_id=? AND id>? AND section_uuid=?;`,
            [markerId, checkpointActionId, sectionUuid]);
    }

    /**
     * Retrieve the latest action for the given marker that was recorded after the given checkpoint, if any.
     * @param {number} checkpointActionId
     * @param {number} markerId
     * @returns {MarkerAction|undefined} */
    latestActionSince(checkpointActionId, markerId) {
        const uuidQuery = this.#sectionUuidQuery();
        return this.#actions.get(
            `SELECT * FROM actions WHERE id>? AND marker_id=? AND ${uuidQuery.clause} ORDER BY id DESC LIMIT 1;`,
            [checkpointActionId, markerId, ...uuidQuery.parameters]);
    }

    /**
     * Run the given (synchronous) operation in a transaction. If it fails, any changes it made to the backup database are undone.
     * @param {() => void} operation Can't start its own backup database transactions. */
    runInTransaction(operation) {
        this.#actions.exec('BEGIN IMMEDIATE TRANSACTION;');
        try {
            operation();
            this.#actions.exec('COMMIT TRANSACTION;');
        } catch (err) {
            this.#actions.rollbackIfActive();
            throw err;
        }
    }

    /**
     * Remap marker ids in backup actions for a detached commit, for markers that were created in the
     * fork but have a different id in the live database. Must be called inside a transaction.
     *
     * marker_id/restores_id are only remapped for in-session actions, but restored_id is remapped for
     * all rows, since restoring a purged marker during the session sets restored_id on the *original*
     * (pre-session) rows to point at the new marker.
     * @param {number} checkpointActionId
     * @param {{[oldId: number]: number}} markerIdMap
     * @returns {number} Number of marker ids remapped. */
    remapMarkerIdsSince(checkpointActionId, markerIdMap) {
        const remapEntries = Object.entries(markerIdMap || {})
            .map(([oldId, newId]) => [parseInt(oldId), parseInt(newId)])
            .filter(([oldId, newId]) => !isNaN(oldId) && !isNaN(newId) && oldId !== newId);

        if (remapEntries.length === 0) {
            return 0;
        }

        // Remap in two phases via temporary negative ids, otherwise chained mappings (A->B, B->C) would
        // move A's actions to C. Offset by 10 so we never collide with the -1/-2 restored_id sentinels.
        const tempId = id => -(id + 10);
        const uuidQuery = this.#sectionUuidQuery();

        // Phase 1: old ids -> temporary ids. marker_id/restores_id are scoped to in-session actions.
        for (const [oldId] of remapEntries) {
            for (const column of ['marker_id', 'restores_id']) {
                this.#actions.run(
                    `UPDATE actions SET ${column}=? WHERE id>? AND ${column}=? AND ${uuidQuery.clause};`,
                    [tempId(oldId), checkpointActionId, oldId, ...uuidQuery.parameters]);
            }

            this.#actions.run(
                `UPDATE actions SET restored_id=? WHERE restored_id=? AND ${uuidQuery.clause};`,
                [tempId(oldId), oldId, ...uuidQuery.parameters]);
        }

        // Phase 2: temporary ids -> new ids. Temporary ids only exist where phase 1 put them.
        for (const [oldId, newId] of remapEntries) {
            for (const column of ['marker_id', 'restores_id', 'restored_id']) {
                this.#actions.run(
                    `UPDATE actions SET ${column}=? WHERE ${column}=? AND ${uuidQuery.clause};`,
                    [newId, tempId(oldId), ...uuidQuery.parameters]);
            }
        }

        return remapEntries.length;
    }

    /**
     * After undoing the creation of an in-session marker, clear restored_id pointers to it. If the marker
     * was a restored purged marker, this makes the original purged marker show up as purged again.
     * @param {number} markerId The id of the (no longer existing) in-session marker.
     * @returns {boolean} Whether any rows were updated. */
    clearRestoredIdsPointingTo(markerId) {
        const uuidQuery = this.#sectionUuidQuery();
        const count = this.#actions.get(
            `SELECT COUNT(*) AS count FROM actions WHERE restored_id=? AND ${uuidQuery.clause};`,
            [markerId, ...uuidQuery.parameters]).count;
        if (count === 0) {
            return false;
        }

        this.#actions.run(
            `UPDATE actions SET restored_id=NULL WHERE restored_id=? AND ${uuidQuery.clause};`,
            [markerId, ...uuidQuery.parameters]);
        return true;
    }

    /**
     * Rebuild the purged marker cache from scratch. */
    rebuildPurges() {
        this.#purgeCache = null;
        this.buildAllPurges();
    }

    /**
     * Recompute the in-memory created/modified data for a single marker from its latest action.
     * @param {number} markerId */
    refreshMarkerEditData(markerId) {
        const uuidQuery = this.#sectionUuidQuery();
        /** @type {MarkerAction|undefined} */
        const latest = this.#actions.get(
            `SELECT * FROM actions WHERE marker_id=? AND restored_id IS NULL AND ${uuidQuery.clause} ORDER BY id DESC LIMIT 1;`,
            [markerId, ...uuidQuery.parameters]);

        MarkerEditCache.deleteMarker(markerId);
        if (latest && latest.op !== MarkerOp.Delete) {
            MarkerEditCache.addMarker(markerId, { userCreated : !!latest.user_created, modifiedAt : latest.modified_at });
        }
    }

    /**
     * Checks for markers that the backup database thinks should exist, but aren't in the Plex database.
     * @param {number} metadataId
     * @returns {MarkerAction[]}
     * @throws {ServerError} On failure. */
    checkForPurges(metadataId) {
        const incompleteDetachedActionIds = this.#incompleteDetachedActionIdSet();
        const markerData = PlexQueries.getMarkersAuto(metadataId);
        const existingMarkers = markerData.markers;
        const typeInfo = markerData.typeInfo;

        const markerMap = {};
        for (const marker of existingMarkers) {
            markerMap[marker.id] = marker;
        }

        const mediaType = this.#columnFromMediaType(typeInfo.metadata_type);
        /** @type {{[parentId: number]: MarkerAction[]}} */
        const baseItemMap = {};
        const actions = this.#getExpectedMarkers(metadataId, mediaType, typeInfo.section_id);
        const itemsInSection = PlexQueries.itemsInSection(actions.map(a => a.parent_id), typeInfo.section_id);
        for (const action of actions) {
            // Don't add markers that exist in the database, whose last recorded action was a delete,
            // or whose episode has been moved to a different library.
            if (!markerMap[action.marker_id] && action.op !== MarkerOp.Delete && itemsInSection.has(action.parent_id)) {
                this.#tagIncompleteDetachedAction(action, incompleteDetachedActionIds);
                // Note: while this is "cleaner", it's a bit gross since it doesn't work with
                // primitives, only objects due to reference semantics.
                (baseItemMap[action.parent_id] ??= []).push(action);
            }
        }

        if (typeInfo.metadata_type === MetadataType.Movie) {
            this.#populateMovieData(baseItemMap);
        } else {
            this.#populateEpisodeData(baseItemMap);
        }

        /** @type {MarkerAction[]} */
        let pruned = [];
        for (const baseItemActions of Object.values(baseItemMap)) {
            pruned = pruned.concat(baseItemActions);
        }

        return pruned;
    }

    /**
     * Find and attach episode data for the given episodes.
     * @param {{ [episodeId: number]: MarkerAction[] }} episodeMap  */
    #populateEpisodeData(episodeMap) {
        if (Object.keys(episodeMap).length === 0) {
            return;
        }

        const episodes = PlexQueries.getEpisodesFromList(Object.keys(episodeMap).map(k => parseInt(k)));
        for (const episode of episodes) {
            if (!episodeMap[episode.id]) {
                Log.warn(`Couldn't find episode ${episode.id} in purge list.`);
                continue;
            }

            const episodeData = new EpisodeData(episode);
            for (const markerAction of episodeMap[episode.id]) {
                markerAction.episodeData = episodeData;
            }
        }

        for (const eid of Object.keys(episodeMap)) {
            // This should only happen when the episode doesn't exist anymore.
            // TODO: Use GUID matching in backup db in addition to metadata id.
            // But still scope it to the same library to prevent cross-library contamination.
            if (!episodeMap[eid][0].episodeData) {
                delete episodeMap[eid];
            }
        }
    }

    /**
     * Find and attach movie data for the given movies.
     * _Very_ similar to populateEpisodeData. What can be shared?
     * TODO: can markerAction.episodeData and markerAction.movieData be combined?
     * @param {{[movieId: number]: MarkerAction[] }} movieMap */
    #populateMovieData(movieMap) {
        if (Object.keys(movieMap).length === 0) {
            return;
        }

        const movies = PlexQueries.getMoviesFromList(Object.keys(movieMap).map(k => parseInt(k)));
        for (const movie of movies) {
            if (!movieMap[movie.id]) {
                Log.warn(`Couldn't find movie ${movie.id} in purge list.`);
                continue;
            }

            const movieData = new MovieData(movie);
            for (const markerAction of movieMap[movie.id]) {
                markerAction.movieData = movieData;
            }
        }

        for (const mid of Object.keys(movieMap)) {
            // See eid loop in populateEpisodeData
            if (!movieMap[mid][0].movieData) {
                delete movieMap[mid];
            }
        }
    }

    /**
     * Return a query that will grab the latest action for each marker associated with the current server.
     * @param {boolean} guidCheck `true` if we're checking for episode guids, in which case we don't care about ignored actions. */
    #allActionsQuery(guidCheck=false) {
        const uuidQuery = this.#sectionUuidQuery();
        const parameters = uuidQuery.parameters;

        const query = `
SELECT *, MAX(id) FROM actions
WHERE ${uuidQuery.clause} AND restored_id IS NULL ${guidCheck ? 'AND parent_guid IS NULL' : ''}
GROUP BY marker_id, section_uuid
ORDER BY id DESC;`;

        return {
            query,
            parameters,
        };
    }

    /**
     * Queries the backup database for markers from all sections of the server and checks
     * whether they exist in the Plex database.
     * @returns {void} */
    buildAllPurges() {
        const allActionsQuery = this.#allActionsQuery();

        /** @type {MarkerAction[]} */
        const actions = this.#actions.all(allActionsQuery.query, allActionsQuery.parameters);

        // If we need to update ids, hold off for now and rerun buildAllPurges once complete (schema 1 to 2).
        if (this.#verifySectionIds(actions)) {
            return this.buildAllPurges();
        }

        // We're about to check every section against the current state of the marker cache.
        this.#purgesBuiltAt = MarkerCache.lastChangeId();
        this.#sectionPurgesBuiltAt.clear();
        const readded = this.#findPurges(actions);

        // If no purged markers were found, initialize an empty cache to indicate that.
        this.#purgeCache ??= {};

        const purgeCount = this.purgeCount();
        if (purgeCount > 0) {
            Log.warn(`Found ${purgeCount} purged markers to be addressed (${readded.size} readded).`);
        } else {
            Log.info(`Looked for purged markers and didn't find any`);
        }
    }

    /**
     * Look for purged markers in the given section again if the marker cache found that items or markers in it changed
     * since we last looked, e.g. because Plex deleted a marker we know about, or added back a marker that was deleted.
     * The marker cache only looks for changes when a section is used, and only reads the section when something
     * looks like it changed, so this doesn't touch the Plex database if nothing changed.
     * @param {number} sectionId */
    #refreshSectionPurges(sectionId) {
        if (!this.#purgeCache || !MarkerCache) {
            return;
        }

        const changeId = MarkerCache.sectionChangeId(sectionId);
        if (changeId <= (this.#sectionPurgesBuiltAt.get(sectionId) ?? this.#purgesBuiltAt) || !this.#ensureSection(sectionId)) {
            return;
        }

        const start = performance.now();
        const previous = this.#purgeCache[sectionId];
        /** @type {Set<MarkerAction>} */
        let readded;
        try {
            /** @type {MarkerAction[]} */
            const actions = this.#actions.all(`
SELECT *, MAX(id) FROM actions
WHERE section_uuid=? AND restored_id IS NULL
GROUP BY marker_id
ORDER BY id DESC;`, [this.#uuids[sectionId]]);

            delete this.#purgeCache[sectionId];
            readded = this.#findPurges(actions);
        } catch (err) {
            // Keep the purges we already had instead of a partial list, and try again next time.
            Log.error(err.message, `Unable to look for purged markers in section ${sectionId}`);
            if (previous) {
                this.#purgeCache[sectionId] = previous;
            } else {
                delete this.#purgeCache[sectionId];
            }

            return;
        }

        this.#sectionPurgesBuiltAt.set(sectionId, changeId);
        Log.verbose(`Section ${sectionId} changed, found ${this.#purgedActionsInSection(sectionId).length} purged markers ` +
            `(${readded.size} readded) in ${(performance.now() - start).toFixed(1)}ms`);
    }

    /**
     * Add markers that the given latest action of each marker says should exist, but don't, to the purge cache.
     * @param {MarkerAction[]} actions
     * @returns {Set<MarkerAction>} The deleted markers that were added back. */
    #findPurges(actions) {
        const incompleteDetachedActionIds = this.#incompleteDetachedActionIdSet();

        /** @type {{ [sectionId: number]: number[] }} */
        const disconnected = {};
        /** @type {Set<number>} */
        const noGuid = new Set();
        for (const action of actions) {
            if (action.op === MarkerOp.Delete) {
                continue; // Deletes are handled separately.
            }

            // TODO: UI similar to bulk add - show what conflicts with existing markers.
            //       Conflict resolution similar to bulk add, with new 'replace' option.
            //       Integrate into bulk action base table for multiselect, etc
            if (!MarkerCache.baseItemInSection(action.parent_id, action.section_id)) {
                const inOtherSection = MarkerCache.baseItemExists(action.parent_id);
                if (inOtherSection && MarkerCache.markerExists(action.marker_id)) {
                    continue; // The item was moved to a different library, but the marker wasn't lost.
                }

                if (!action.parent_guid) {
                    if (inOtherSection) {
                        // We can't look for a match, but it's not gone for good, since it could be moved back.
                        noGuid.add(action.id);
                        continue;
                    }

                    // Episode doesn't exist and we don't have a guid to associate in the future, mark as ignored
                    Log.warn(`Episode for marker id ${action.id} not found, marking as ignored since it cannot be recovered.`);
                    (disconnected[action.section_id] ??= []).push(action.marker_id);
                    continue;
                }

                // Only look in the action's own library. Other libraries might have an unrelated copy
                // of the same item (e.g. HD and 4K libraries) that should never be changed.
                const fromGuid = (action.show_id === -1 ?
                    PlexQueries.getMovieFromGuid(action.parent_guid, action.section_id) :
                    PlexQueries.getEpisodeFromGuid(action.parent_guid, action.section_id));
                if (!fromGuid) {
                    noGuid.add(action.id);
                    continue;
                }

                // Query should guarantee that we only parse a single marker once, so we can call this here
                // without worrying about running this multiple times for the same marker when parsing all actions.
                this.#updateMarkerMetadataIds(action, fromGuid);
            }

            if (MarkerCache.baseItemInSection(action.parent_id, action.section_id) && !MarkerCache.markerExists(action.marker_id)) {
                this.#tagIncompleteDetachedAction(action, incompleteDetachedActionIds);
                this.#addToPurgeMap(action);
            }
        }

        const readded = this.#readdCheck(actions, incompleteDetachedActionIds);

        if (noGuid.size > 0) {
            Log.verbose(`No episode found for ${noGuid.size} marker ids` +
                (noGuid.size < 10 ? ` (${Array.from(noGuid).join(', ')})` : '') +
                `, but keeping around in case the episode guid is added in the future.`);
        }

        // Ignore disconnected markers all at once
        for (const [sectionId, markerIds] of Object.entries(disconnected)) {
            this.ignorePurgedMarkers(markerIds, [] /*readdedIds*/, parseInt(sectionId));
        }

        return readded;
    }

    /**
     * Updates the metadata ids associated with a given marker (e.g. after an episode is deleted and re-added).
     * @param {MarkerAction} action
     * @param {{ id: number, season_id: number, show_id: number }} newItem The item `action` now belongs to. */
    #updateMarkerMetadataIds(action, newItem) {
        const query = `UPDATE actions SET parent_id=?, season_id=?, show_id=? WHERE marker_id=? AND section_uuid=?`;
        this.#actions.run(query, [newItem.id, newItem.season_id, newItem.show_id, action.marker_id, action.section_uuid]);

        action.parent_id = newItem.id;
        action.season_id = newItem.season_id;
        action.show_id = newItem.show_id;
    }

    /**
     * Find and return Plex-generated markers that were deleted and have since been added back.
     * @param {MarkerAction[]} markerActions All marker actions
     * @param {Set<number>} incompleteDetachedActionIds */
    #readdCheck(markerActions, incompleteDetachedActionIds) {
        /** @typedef {{ [start: number]: { [end: number]: MarkerAction } }} MarkerTimingMap */
        // showId/SeasonId == -1 for movies, and it helps keep the structure simpler versus separate mapping logic.
        /** @typedef {{ [showId: number]: { [seasonId: number]: { [baseId: number]: MarkerTimingMap  } } }} ServerMarkerTimingMap */
        /**
         * Map of Plex-generated markers that have been deleted. Used to find markers that Plex has since re-added.
         * @type {ServerMarkerTimingMap} */
        const deleteMap = {};
        /** @type {Set<MarkerAction>} */
        const deletedPlexMarkers = new Set();
        /**
         * Markers whose latest action says they exist, i.e. markers the user added (by hand, import, or restore) or
         * edited. A deleted Plex marker that matches one of these wasn't added back by Plex.
         * @type {Set<string>} */
        const knownMarkers = new Set();
        const markerKey = (sectionUuid, markerId) => `${sectionUuid}|${markerId}`;
        for (const action of markerActions) {
            if (action.op !== MarkerOp.Delete) {
                knownMarkers.add(markerKey(action.section_uuid, action.marker_id));
                continue;
            }

            if (!action.user_created && MarkerCache.baseItemInSection(action.parent_id, action.section_id)) {
                // We can hit cycles of user delete > readd > use delete > readd > ... - Only add the most recently deleted item.
                const bucket =
                    ((((deleteMap[action.show_id] ??= {})[action.season_id] ??= {})[action.parent_id] ??= {})[action.start] ??= {});
                const a = bucket[action.end];
                if (!a || a.modified_at < action.modified_at) {
                    deletedPlexMarkers.delete(a);
                    deletedPlexMarkers.add(action);
                    bucket[action.end] = action;
                }
            }
        }

        /** @type {Set<MarkerAction>} */
        const readded = new Set();
        const existingMarkers = MarkerCache.existingMarkerMapFromDeletes(Array.from(deletedPlexMarkers));
        for (const deleted of deletedPlexMarkers) {
            const existingId = existingMarkers[deleted.show_id]?.[deleted.season_id]?.[deleted.parent_id]?.[deleted.start]?.[deleted.end];
            if (existingId && !knownMarkers.has(markerKey(deleted.section_uuid, existingId))) {
                deleted.readded = true;
                deleted.readded_id = existingId;
                this.#tagIncompleteDetachedAction(deleted, incompleteDetachedActionIds);
                this.#addToPurgeMap(deleted);
                readded.add(deleted);
            }
        }

        return readded;
    }

    /**
     * Add the given marker action to the purge map.
     * @param {MarkerAction} action */
    #addToPurgeMap(action) {
        this.#purgeCache ??= {};

        // Each instance of this application is tied to a single server's database,
        // so it's okay to use the section_id instead of the globally unique section_uuid.
        const section = this.#purgeCache[action.section_id] ??= {};
        if (this.#sectionTypes[action.section_id] === MetadataType.Movie) {
            (section[action.parent_id] ??= {})[action.marker_id] = action;
        } else {
            const show = section[action.show_id] ??= {};
            const season = show[action.season_id] ??= {};
            (season[action.parent_id] ??= {})[action.marker_id] = action;
        }
    }

    /**
     * Remove the given marker action from the purge cache.
     * @param {MarkerAction} action */
    #removeFromPurgeMap(action) {
        /* eslint-disable padding-line-between-statements */
        if (!this.#purgeCache) { return; }
        if (!this.#purgeCache[action.section_id]) { return; }
        const section = this.#purgeCache[action.section_id];
        if (this.#sectionTypes[action.section_id] === MetadataType.Movie) {
            if (!section[action.parent_id]) { return; }
            const movie = section[action.parent_id];
            if (!movie[action.marker_id]) { return; }
            delete movie[action.marker_id];
            if (Object.keys(movie).length === 0) { delete section[action.parent_id]; }
        } else {
            if (!section[action.show_id]) { return; }
            /** @type {PurgeShow} */
            const show = section[action.show_id];
            if (!show[action.season_id]) { return; }
            const season = show[action.season_id];
            if (!season[action.parent_id]) { return; }
            const episode = season[action.parent_id];
            if (!episode[action.marker_id]) { return; }

            if (episode[action.marker_id]) { delete episode[action.marker_id]; }

            if (Object.keys(episode).length === 0) { delete season[action.parent_id]; }
            if (Object.keys(season).length === 0) { delete show[action.season_id]; }
            if (Object.keys(show).length === 0) { delete section[action.show_id]; }
        }

        if (Object.keys(section).length === 0) { delete this.#purgeCache[action.section_id]; }
        /* eslint-enable */
    }

    /** @returns The number of purged markers found for the entire server. */
    purgeCount() {
        if (!this.#purgeCache) {
            return 0; // Didn't initialize main purge cache, return 0
        }

        let count = 0;
        for (const [sectionId, section] of Object.entries(this.#purgeCache)) {
            if (this.#sectionTypes[sectionId] === MetadataType.Movie) {
                // Movies don't have the hierarchy
                for (const movie of Object.values(section)) {
                    count += Object.keys(movie).length;
                }

                continue;
            }

            // Otherwise we have the full show/season/episode/marker hierarchy
            for (const show of Object.values(section)) {
                for (const season of Object.values(show)) {
                    for (const episode of Object.values(season)) {
                        count += Object.keys(episode).length;
                    }
                }
            }
        }

        return count;
    }

    /**
     * Retrieve purged markers for the given library section.
     * @param {number} sectionId The section to parse.
     * @returns {PurgeMovieSection|PurgeShowSection} Tree of purged `MarkerAction`s.
     * @throws {ServerError} If the cache is not initialized or the section does not exist. */
    purgesForSection(sectionId) {
        this.#refreshSectionPurges(sectionId);
        return this.#purgesForSectionInternal(sectionId, true /*populateData*/);
    }

    /**
     * Retrieve purged markers for the given library section.
     * @param {number} sectionId The section to parse.
     * @param {boolean} populateData Whether to grab movie/episode data for each marker. This will
     *        be false when we're wiping out a section, since we just want the base data to delete.
     * @returns {PurgeMovieSection|PurgeShowSection} */
    #purgesForSectionInternal(sectionId, populateData) {
        if (!this.#purgeCache) {
            throw new ServerError('Purge cache not initialized, cannot query for purges.', 500);
        }

        if (!this.#purgeCache[sectionId]) {
            return {};
        }

        if (this.#sectionTypes[sectionId] === MetadataType.Movie) {
            return this.#purgesForMovieSection(sectionId, populateData);
        }

        return this.#purgesForTVSection(sectionId, populateData);
    }

    /**
     * @param {number} sectionId
     * @param {boolean} populateData
     * @returns {PurgeShowSection} */
    #purgesForTVSection(sectionId, populateData) {
        const needsEpisodeData = {};
        for (const show of Object.values(this.#purgeCache[sectionId])) {
            for (const season of Object.values(show)) {
                for (const episode of Object.values(season)) {
                    for (const markerAction of Object.values(episode)) {
                        if (!markerAction.episodeData) {
                            (needsEpisodeData[markerAction.parent_id] ??= []).push(markerAction);
                        }
                    }
                }
            }
        }

        if (populateData) {
            this.#populateEpisodeData(needsEpisodeData);
        }

        return this.#purgeCache[sectionId];
    }

    /**
     * Retrieve all purged markers associated with the given movie library
     * @param {number} sectionId
     * @returns {PurgeMovieSection} */
    #purgesForMovieSection(sectionId, populateData) {
        const needsMovieData = {};
        for (const movie of Object.values(this.#purgeCache[sectionId])) {
            for (const markerAction of Object.values(movie)) {
                if (!markerAction.movieData) {
                    (needsMovieData[markerAction.parent_id] ??= []).push(markerAction);
                }
            }
        }

        if (populateData) {
            this.#populateMovieData(needsMovieData);
        }

        return this.#purgeCache[sectionId];
    }

    /**
     * @param {number} mediaType The metadata_type from the Plex database.
     * @returns The corresponding string for the media type.
     * @throws {ServerError} if `mediaType` is not an episode, season, or series. */
    #columnFromMediaType(mediaType) {
        switch (mediaType) {
            case MetadataType.Show: return 'show';
            case MetadataType.Season: return 'season';
            case MetadataType.Episode: case MetadataType.Movie: return 'parent';
            default:
                Log.error(`The caller should have verified a valid value already.`);
                throw new ServerError(`columnFromMediaType: Unexpected media type ${mediaType}`, 400);
        }
    }

    /**
     * Retrieve the list of markers that we expect to exist in the Plex database for a media item.
     * @param {number} metadataId
     * @param {string} mediaType The type metadataId points to (parent, season, or show)
     * @param {number} sectionId
     * @returns {MarkerAction[]}*/
    #getExpectedMarkers(metadataId, mediaType, sectionId) {
        // Get the latest marker action for each marker associated with the given metadataId,
        // ignoring those whose last operation was a delete.
        const query = `
SELECT *, MAX(id) FROM actions
WHERE ${mediaType}_id=? AND section_uuid=? AND restored_id IS NULL
GROUP BY marker_id, ${mediaType}_id, section_uuid
ORDER BY id DESC;`;
        const parameters = [metadataId, this.#uuids[sectionId]];

        /**@type {MarkerAction[]}*/
        const actions = this.#actions.all(query, parameters);
        if (this.#verifySectionIds(actions)) {
            return this.#getExpectedMarkers(metadataId, mediaType, sectionId);
        }

        return actions;
    }

    /**
     * Retrieve all actions for the given marker ids.
     * @param {number[]} markerIds
     * @param {number} sectionId
     * @returns {MarkerAction[]} */
    #getActionsForIds(markerIds, sectionId) {
        /** @type {DbArrayParameters} */
        const parameters = [];

        // Faster to just grab everything and filter ourselves, and also gets
        // around sqlite limits to the number of variables allowed.
        if (markerIds.length > 500) {
            const markerSet = new Set(markerIds);
            const query = `SELECT * FROM actions WHERE section_uuid=? ORDER BY id desc;`;
            parameters.push(this.#uuids[sectionId]);
            /** @type {MarkerAction[]} */
            const rows = this.#actions.all(query, parameters);
            return rows.filter(m => markerSet.has(m.marker_id));
        }

        let query = 'SELECT * FROM actions WHERE (';
        for (const oldMarkerId of markerIds) {
            if (isNaN(oldMarkerId)) {
                throw new ServerError(`Trying to restore an invalid marker id ${oldMarkerId}`, 400);
            }

            parameters.push(oldMarkerId);
            query += `marker_id=? OR `;
        }

        query = query.substring(0, query.length - 4);
        parameters.push(this.#uuids[sectionId]);
        query += `) AND section_uuid=? ORDER BY id DESC;`;

        /** @type {MarkerAction[]} */
        return this.#actions.all(query, parameters);
    }

    /**
     * Attempts to restore the markers specified by the given ids
     * @param {number[]} oldMarkerIds The ids of the old markers we're trying to restore.
     * @param {number} sectionId The id of the section the old marker belonged to.
     * @param {number} resolveType How to resolve overlapping markers. */
    restoreMarkers(oldMarkerIds, sectionId, resolveType) {
        if (!this.#ensureSection(sectionId)) {
            throw new ServerError(`Unable to restore marker - unexpected section id: ${sectionId}`, 400);
        }

        if (oldMarkerIds.length === 0) {
            // Nothing to do.
            return { restoredMarkers : [], deletedMarkers : [], modifiedMarkers : [], ignoredMarkers : 0, skippedMarkers : 0 };
        }

        Log.verbose(`Attempting to restore ${oldMarkerIds.length} marker(s).`);
        const rows = this.#getActionsForIds(oldMarkerIds, sectionId);
        if (rows.length === 0) {
            throw new ServerError(`No markers found with ids ${oldMarkerIds} to restore.`, 400);
        }

        /** @type {Set<number>} */
        const foundMarkers = new Set();

        /** @type {{ [parent_id: number] : MarkerAction[] }} */
        const toRestore = {};
        for (const markerAction of rows) {
            if (foundMarkers.has(markerAction.marker_id)) {
                continue;
            }

            foundMarkers.add(markerAction.marker_id);
            (toRestore[markerAction.parent_id] ??= []).push(markerAction);
        }

        // Never touch items outside of the library we're restoring, e.g. if the client's data is out of date.
        let skippedMarkers = 0;
        const itemsInSection = PlexQueries.itemsInSection(Object.keys(toRestore).map(id => parseInt(id)), sectionId);
        for (const [parentId, actions] of Object.entries(toRestore)) {
            if (!itemsInSection.has(parseInt(parentId))) {
                Log.warn(`Not restoring ${actions.length} marker(s) for item ${parentId}, it isn't in library ${sectionId}.`);
                skippedMarkers += actions.length;
                delete toRestore[parentId];
            }
        }

        if (Object.keys(toRestore).length === 0) {
            return { restoredMarkers : [], deletedMarkers : [], modifiedMarkers : [], ignoredMarkers : 0, skippedMarkers : skippedMarkers };
        }

        const markerData = PlexQueries.bulkRestore(toRestore, sectionId, this.#sectionTypes[sectionId], resolveType);

        // First thing to log is deletes, as we want order to indicate that they were replaced by subsequent entries.
        const deletedMarkers = markerData.deletedMarkers.map(x => new MarkerData(x));
        if (deletedMarkers.length > 0) {
            this.recordDeletes(deletedMarkers);
        }

        // Then record edits
        /** @type {MarkerData[]} */
        const editedMarkers = [];
        if (markerData.modifiedMarkers.length > 0) {
            /** @type {OldMarkerTimings} */
            const oldTimings = {};
            for (const mod of markerData.modifiedMarkers) {
                const edited = mod.marker;
                const newData = mod.newData;
                oldTimings[edited.id] = { start : edited.start, end : edited.end };
                edited.start = newData.newStart;
                edited.end = newData.newEnd;
                edited.modified_date = newData.newModified;
                edited.marker_type = newData.newType;
                edited.final = newData.newFinal;
                editedMarkers.push(new MarkerData(edited));
            }

            this.recordEdits(editedMarkers, oldTimings);
        }

        // Then the ones we actually restored.
        const newMarkers = markerData.newMarkers;

        /** @type {{ marker: RawMarkerData, oldAction: MarkerAction}[]} */
        let restoredList = [];

        // Merging can give multiple actions the same timings, but we only restore the one that isn't ignored.
        const ignoredActions = new Set(markerData.ignoredActions);
        const getOldActions = marker => toRestore[marker.parent_id].filter(
            a => a.start === marker.start && a.end === marker.end && !ignoredActions.has(a));

        for (const newMarker of newMarkers) {
            const oldAction = getOldActions(newMarker);
            if (oldAction.length !== 1) {
                Log.warn(`Unable to match new marker against old marker action, some things may be out of sync.`);
                continue;
            }

            const firstOldAction = oldAction[0];
            restoredList.push({ marker : newMarker, oldAction : firstOldAction });

            // We fire and forget the restoration action, so we're really just assuming we did
            // the right thing and preemptively remove it from the purge map.
            this.#removeFromPurgeMap(firstOldAction);
        }

        this.recordRestores(restoredList, sectionId);

        // Then "ignored via identical" markers, where we pretend the exiting marker is the one
        // we created to restore the purged one.
        const ignoredMarkers = markerData.identicalMarkers;
        restoredList = [];

        // Essentially the same loop as above, but separate to distinguish between newly added and existing markers
        for (const ignoredMarker of ignoredMarkers) {
            let oldAction = getOldActions(ignoredMarker);
            if (oldAction.length !== 1) {
                Log.warn(`Unable to match identical marker against old marker action, some things may be out of sync.`);
                continue;
            }

            oldAction = oldAction[0];
            Log.tmi(`restoreMarkers: Identical marker found, setting it as the restored id.`);
            restoredList.push({ marker : ignoredMarker, oldAction : oldAction });
            this.#removeFromPurgeMap(oldAction);
        }

        this.recordRestores(restoredList, sectionId);

        // Finally, ignore anything that we decided to ignore based on the resolution type/overlapping status.
        if (markerData.ignoredActions.length > 0) {
            this.ignorePurgedMarkers(markerData.ignoredActions.map(a => a.marker_id), [] /*readdedIds*/, sectionId);
        }

        // Return everything that might require a client-side update: restored, deleted existing, and modifiedExisting.
        // TODO: converge to processing either MarkerData or RawMarkerData throughout. E.g. MarkerCache prefers
        //       RawMarkerData, but BackupManager prefers MarkerData, leading to excessive conversions.
        return {
            restoredMarkers : newMarkers,
            deletedMarkers : deletedMarkers,
            modifiedMarkers : editedMarkers,
            ignoredMarkers : ignoredMarkers.length + markerData.ignoredActions.length,
            skippedMarkers : skippedMarkers,
        };
    }

    /**
     * Ignores purged markers to exclude them from purge queries.
     * @param {number[]} purgedIds The ids of the old markers we're trying to ignore.
     * @param {number[]} readdedIds The ids of previously deleted markers that have been readded, but we want to ignore.
     * @param {number} sectionId The id of the section the old markers belonged to. */
    ignorePurgedMarkers(purgedIds, readdedIds, sectionId) {
        if (!this.#ensureSection(sectionId)) {
            throw new ServerError(`Unable to ignore marker - unexpected section id: ${sectionId}`, 400);
        }

        /** @type {Set<number>} */
        const idSet = new Set();
        Log.verbose(`Attempting to ignore ${purgedIds.length} purged marker(s).`);

        // Set the restored_id to -1, which will exclude it from the 'look for purged' query,
        // while also letting us know that there isn't a real marker that restored it.
        const transaction = new TransactionBuilder(this.#actions);
        const sectionUuid = this.#uuids[sectionId];

        const ignoreMarkers = (ids, restoredId) => {
            for (const oldMarkerId of ids) {
                if (isNaN(oldMarkerId)) {
                    throw new ServerError(`Trying to restore an invalid marker id ${oldMarkerId}`, 400);
                }

                idSet.add(oldMarkerId);
                transaction.addStatement(
                    `UPDATE actions SET restored_id=${restoredId} WHERE marker_id=? AND section_uuid=?`, [oldMarkerId, sectionUuid]);
            }
        };

        ignoreMarkers(purgedIds, -1);
        Log.verbose(`Attempting to ignore ${readdedIds.length} readded marker(s).`);

        // Only difference from "regular" purged markers is the restored_id. Commit both together
        // so an invalid readded id or a failure doesn't leave only the purged markers ignored.
        ignoreMarkers(readdedIds, -2);
        transaction.exec();

        if (this.#purgeCache) {
            this.#removeFromPurgeCache(idSet, sectionId);
        }
    }

    /**
     * Delete markers that were previously deleted but have since been re-added.
     * @param {{ oldId: number, newId: number }[]} markerInfo Array of marker ID mappings
     * @param {number} sectionId */
    redeleteMarkers(markerInfo, sectionId) {
        if (markerInfo.length < 1) {
            return [];
        }

        if (!this.#ensureSection(sectionId)) {
            throw new ServerError(`Unable to re-delete marker - unexpected section id: ${sectionId}`, 400);
        }

        // Only delete the markers we found that Plex re-added. Anything else might be a marker the user wants
        // to keep, e.g. if the client's view is out of date. Check everything first so we don't delete anything
        // if part of the request is invalid.
        const readdedIds = new Map();
        for (const action of this.#purgedActionsInSection(sectionId)) {
            if (action.readded) {
                readdedIds.set(action.marker_id, action.readded_id);
            }
        }

        for (const readded of markerInfo) {
            if (!readdedIds.has(readded.oldId) || readdedIds.get(readded.oldId) !== readded.newId) {
                throw new ServerError(
                    `Unable to re-delete marker ${readded.newId}, it isn't the re-added copy of marker ${readded.oldId}.`, 400);
            }
        }

        // Like restores, never touch items outside of the given library.
        const readdedMarkers = PlexQueries.getMarkersFromIds(markerInfo.map(m => m.newId));
        const toDelete = readdedMarkers.filter(m => m.section_id === sectionId);
        const otherSectionIds = new Set(readdedMarkers.filter(m => m.section_id !== sectionId).map(m => m.id));

        const sectionUuid = this.#uuids[sectionId];
        const transaction = new TransactionBuilder(this.#actions);

        const toRemoveFromPurgeCache = new Set();
        for (const readded of markerInfo) {
            if (otherSectionIds.has(readded.newId)) {
                Log.warn(`Not re-deleting marker ${readded.newId}, it isn't in library ${sectionId}.`);
                continue;
            }

            // Use -2 as a sentinel to indicate that even though this marker doesn't have a "restoring" marker,
            // it should be ignored when looking for purged/readded markers.
            transaction.addStatement(
                `UPDATE actions SET restored_id=-2 WHERE marker_id=? and section_uuid=?`, [readded.oldId, sectionUuid]);
            toRemoveFromPurgeCache.add(readded.oldId);
        }

        // Delete the new markers before marking them as handled, so a failure here doesn't leave
        // re-added markers in Plex that the backup database thinks were dealt with.
        PlexQueries.bulkDelete(toDelete);
        const toRecord = toDelete.map(m => new MarkerData(m));

        // The markers are gone from Plex now, so don't throw, which would keep the caller from
        // updating the marker cache. At worst, the user is asked again if Plex re-adds them again.
        try {
            transaction.exec();
        } catch (err) {
            Log.error(err.message, 'Unable to mark re-deleted markers as handled');
        }

        this.recordDeletes(toRecord);

        if (this.#purgeCache) {
            this.#removeFromPurgeCache(toRemoveFromPurgeCache, sectionId);
        }

        return toRecord;
    }

    /**
     * Return all purged marker actions in the given section's purge cache.
     * @param {number} sectionId
     * @returns {MarkerAction[]} */
    #purgedActionsInSection(sectionId) {
        const section = this.#purgeCache?.[sectionId];
        if (!section) {
            return [];
        }

        if (this.#sectionTypes[sectionId] === MetadataType.Movie) {
            return Object.values(section).flatMap(movie => Object.values(movie));
        }

        return Object.values(section).flatMap(show => Object.values(show).flatMap(
            season => Object.values(season).flatMap(episode => Object.values(episode))));
    }

    /**
     * Remove all given marker ids from the purge cache.
     * @param {Set<number>} markerIds
     * @param {number} sectionId */
    #removeFromPurgeCache(markerIds, sectionId) {
        if (!this.#purgeCache[sectionId]) {
            return;
        }

        // Inefficient, but I'm lazy
        if (this.#sectionTypes[sectionId] === MetadataType.Movie) {
            for (const movie of Object.values(this.#purgeCache[sectionId])) {
                for (const markerAction of Object.values(movie)) {
                    if (markerIds.has(markerAction.marker_id)) {
                        this.#removeFromPurgeMap(markerAction);
                    }
                }
            }
        } else {
            for (const show of Object.values(this.#purgeCache[sectionId])) {
                for (const season of Object.values(show)) {
                    for (const episode of Object.values(season)) {
                        for (const markerAction of Object.values(episode)) {
                            if (markerIds.has(markerAction.marker_id)) {
                                this.#removeFromPurgeMap(markerAction);
                            }
                        }
                    }
                }
            }
        }
    }

    /**
     * Return whether the given library section exists, including libraries created after we started.
     * @param {number} sectionId */
    hasSection(sectionId) {
        return this.#ensureSection(sectionId);
    }

    /**
     * Erases all traces of the given marker type(s) from the backup database. I.e.
     * deletes items in a completely unrecoverable way.
     * @param {number} sectionId
     * @param {number} deleteType */
    nukeSection(sectionId, deleteType) {
        // Note, the backup database shouldn't have unknown marker types, but still be safe by
        // explicitly only deleting intros and/or credits, not 'commercial' or other unknown types.
        if (!this.hasSection(sectionId)) {
            throw new ServerError(`Unable to delete markers - unexpected section id: ${sectionId}`, 400);
        }

        // A marker's type can change, so only look at its latest type. Otherwise we might only delete some of its
        // entries, and older entries of a marker that we just deleted would make it look like it was lost.
        const params = [this.#uuids[sectionId], this.#uuids[sectionId]];
        let whereClause = `
WHERE section_uuid=? AND marker_id IN (
    SELECT marker_id FROM actions
    WHERE id IN (SELECT MAX(id) FROM actions WHERE section_uuid=? GROUP BY marker_id) AND (`;
        let addText = '';
        for (const markerType of Object.values(MarkerType)) {
            if (MarkerEnum.typeMatch(markerType, deleteType)) {
                addText += ' OR marker_type=?';
                params.push(markerType);
            }
        }

        whereClause += addText.substring(4) + '))';

        /** @type {number} */
        const deleteCount = (this.#actions.get(`SELECT COUNT(*) AS count FROM actions ${whereClause};`, params)).count;

        Log.info(`Removing ${deleteCount} entries from the backup database.`);
        this.#actions.run(`DELETE FROM actions ${whereClause};`, params);

        // Now clear out any purged markers that we just deleted. There might not be any for this section,
        // or we might not have a purge cache at all, e.g. if we ran into an issue when trying to rebuild it.
        // Inefficient, and copy/paste but I'm lazy
        const sectionPurges = this.#purgeCache?.[sectionId] ?? {};
        if (this.#sectionTypes[sectionId] === MetadataType.Movie) {
            for (const movie of Object.values(sectionPurges)) {
                for (const markerAction of Object.values(movie)) {
                    if (MarkerEnum.typeMatch(markerAction.marker_type, deleteType)) {
                        this.#removeFromPurgeMap(markerAction);
                    }
                }
            }
        } else {
            for (const show of Object.values(sectionPurges)) {
                for (const season of Object.values(show)) {
                    for (const episode of Object.values(season)) {
                        for (const markerAction of Object.values(episode)) {
                            if (MarkerEnum.typeMatch(markerAction.marker_type, deleteType)) {
                                this.#removeFromPurgeMap(markerAction);
                            }
                        }
                    }
                }
            }
        }

        // Rebuild marker edit cache from scratch. Not the most efficient,
        // but usage doesn't warrant an optimized solution.
        MarkerEditCache.clear();
        this.#buildMarkerEditDataCache();

        return deleteCount;
    }

    #buildMarkerEditDataCache() {
        // TODO: If/when extended marker stats cannot be turned off, combine with buildAllPurges
        const allActionsQuery = this.#allActionsQuery();

        /** @type {MarkerAction[]} */
        const actions = this.#actions.all(allActionsQuery.query, allActionsQuery.parameters);
        for (const action of actions) {
            if (action.op === MarkerOp.Delete) {
                continue; // Last action was a delete, this marker doesn't exist anymore.
            }

            MarkerEditCache.addMarker(action.marker_id, { userCreated : !!action.user_created, modifiedAt : action.modified_at });
        }
    }
}

export { MarkerBackupManager, Instance as BackupManager, ExtraData, MarkerOp };
