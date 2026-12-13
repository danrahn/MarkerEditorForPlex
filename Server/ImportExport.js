import { createReadStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pipeline } from 'stream';
import { randomUUID } from 'crypto';

import { ContextualLog } from '../Shared/ConsoleLog.js';

import { Config, ProjectRoot } from './Config/MarkerEditorConfig.js';
import { MarkerConflictResolution, MarkerData } from '../Shared/PlexTypes.js';
import { MetadataType, PlexQueries } from './PlexQueryManager.js';
import { ServerEvents, waitForServerEvent } from './ServerEvents.js';
import { BackupManager } from './MarkerBackupManager.js';
import MarkerEditCache from './MarkerEditCache.js';
import { PostCommands } from '../Shared/PostCommands.js';
import { registerCommand } from './Commands/PostCommand.js';
import ServerError from './ServerError.js';
import SqliteDatabase from './SqliteDatabase.js';
import { supportedMarkerType } from '../Shared/MarkerType.js';
import TransactionBuilder from './TransactionBuilder.js';

/** @typedef {!import('express').Response} ExpressResponse */

/** @typedef {!import('./FormDataParse').ParsedFormData} ParsedFormData */
/** @typedef {!import('./FormDataParse').ParsedFormField} ParsedFormField */
/** @typedef {!import('./MarkerCacheManager').MarkerQueryResult} MarkerQueryResult */
/** @typedef {!import('./SqliteDatabase').DbDictParameters} DbDictParameters */
/** @typedef {!import('../Shared/PlexTypes').MarkerAction} MarkerAction */
/** @typedef {!import('../Shared/PlexTypes').OldMarkerTimings} OldMarkerTimings */

/**
 * @typedef {Object} BackupRow
 * @property {number} id
 * @property {string} marker_type
 * @property {number} start
 * @property {number} end
 * @property {number|null} modified_at
 * @property {number} created_at
 * @property {string} extra
 * @property {string} guid
 */

/**
 * @typedef {{
 *  id: number,
 *  season_id: number,
 *  show_id: number,
 *  guid: string,
 *  section_id: number,
 *  metadata_type: number
 * }} MinimalBaseItem
 */

/*
Export table V1:

Keep this pretty simple as far as matching goes. Don't bother with potentially more
specific matching options (matching metadata_id/section_id), just keep track of the
GUID, so that it can be applied to any item in the library that might not be the exact
same file, and should also persist across e.g. the Plex Dance.

| COLUMN       | TYPE          | DESCRIPTION                                                          |
+--------------+---------------+----------------------------------------------------------------------+
| id           | INT           | Autoincrement primary key                                            |
+--------------+---------------+----------------------------------------------------------------------+
| marker_type  | TEXT NOT NULL | The type of marker (intro/credits/etc)                               |
+--------------+---------------+----------------------------------------------------------------------+
| start        | INT NOT NULL  | Start timestamp of the marker (ms)                                   |
+--------------+---------------+----------------------------------------------------------------------+
| end          | INT NOT NULL  | End timestamp of the marker (ms)                                     |
+--------------+---------------+----------------------------------------------------------------------+
| modified_at  | INT [NULL]    | Modified date, if any (epoch seconds). Negative implies user-created |
+--------------+---------------+----------------------------------------------------------------------+
| created_at   | INT NOT NULL  | Create date (epoch seconds)                                          |
+--------------+---------------+----------------------------------------------------------------------+
| extra        | TEXT NOT NULL | Extra data indicating e.g. final credits, and detection version.     |
|              |               | Empty for markers that don't have any (commercials).                 |
+--------------+---------------+----------------------------------------------------------------------+
| guid         | TEXT NOT NULL | GUID of the associated episode/movie                                 |
+--------------+---------------+----------------------------------------------------------------------+

*/

/** Main table schema */
const ExportTable = `
CREATE TABLE IF NOT EXISTS markers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    marker_type  TEXT    NOT NULL,
    start        INTEGER NOT NULL,
    end          INTEGER NOT NULL,
    modified_at  INTEGER DEFAULT NULL,
    created_at   INTEGER NOT NULL,
    extra        TEXT    NOT NULL,
    guid         TEXT    NOT NULL
);`;

const CurrentSchemaVersion = 1;

/** Housekeeping table */
const CheckVersionTable = `
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER);
INSERT INTO schema_version (version) SELECT ${CurrentSchemaVersion} WHERE NOT EXISTS (SELECT * FROM schema_version);`;


const Log = ContextualLog.Create('ImportExport');

/**
 * Static class that handles the import/export of markers
 */
export class DatabaseImportExport {

    /**
     * Exports a database of markers for the given section (or -1 for the entire library)
     * @param {ExpressResponse} response
     * @param {number} sectionId */
    static exportDatabase(response, sectionId) {
        if (isNaN(sectionId)) {
            response.writeHead(400).end('Invalid section id');
            return;
        }

        let sectionName = 'Server';
        if (sectionId !== -1) {
            let valid = false;
            const sections = PlexQueries.getLibraries();
            for (const section of sections) {
                if (section.id === sectionId) {
                    sectionName = `${section.name.replace(/[<>:"/\\|?*\p{Cc}]/gu, '')}[${section.id}]`;
                    valid = true;
                    break;
                }
            }

            if (!valid) {
                response.writeHead(400).end('Invalid section id');
                return;
            }
        }

        // Save to backup subdirectory.
        const backupDir = join(ProjectRoot(), 'Backup', 'MarkerExports');
        mkdirSync(backupDir, { recursive : true });
        const time = new Date();
        const padL = (val, pad=2) => { val = val.toString(); return '0'.repeat(Math.max(0, pad - val.length)) + val; };

        const backupName = `${sectionName}-${time.getFullYear()}.${padL(time.getMonth() + 1)}.` +
                           `${padL(time.getDate())}-${padL(time.getHours())}.${padL(time.getMinutes())}.${padL(time.getSeconds())}.db`;
        const backupFullPath = join(backupDir, backupName);
        if (existsSync(backupFullPath)) {
            Log.warn(`Backup file "${backupName}" already exists, removing first...`);
            rmSync(backupFullPath); // Just bubble up any errors
        }

        const db = SqliteDatabase.OpenDatabase(backupFullPath, true /*allowCreate*/);
        let exported = false;
        try {
            DatabaseImportExport.#writeExport(db, sectionId);
            exported = true;
        } finally {
            // Make sure we don't hold on to the file, even if the export failed.
            db.close();
            if (!exported) {
                // Don't leave a partial export behind. Not a big deal if we can't though.
                try {
                    rmSync(backupFullPath, { force : true });
                } catch (err) {
                    Log.warn(err.message, `Unable to clean up partial marker export`);
                }
            }
        }

        const stats = statSync(backupFullPath);
        if (!stats.isFile()) {
            // Failed to save db file?
            response.writeHead(500).end('Unable to retrieve marker database.');
            return;
        }

        // The section name can contain characters that aren't allowed in headers, so let express encode it.
        const mimetype = 'application/x-sqlite3';
        response.attachment(backupName);
        response.writeHead(200, {
            'Content-Type' : mimetype,
            'Content-Length' : stats.size,
        });

        Log.info(`Successfully created marker backup.`);

        // Unlike pipe(), pipeline() also closes the file if the download is canceled.
        pipeline(createReadStream(backupFullPath), response, err => {
            if (err) {
                Log.warn(err.message, 'Failed to send marker backup');
            }
        });
    }

    /**
     * Writes the markers of the given section (or -1 for the entire library) to the given export database.
     * @param {SqliteDatabase} db
     * @param {number} sectionId */
    static #writeExport(db, sectionId) {
        db.exec(CheckVersionTable);
        db.exec(ExportTable);

        /** @type {DbDictParameters} */
        const params = { tagId : PlexQueries.markerTagId() };
        let query =
`SELECT t.id AS id,
        t.text AS marker_type,
        t.time_offset AS start,
        t.end_time_offset AS end,
        t.created_at AS created_at,
        t.extra_data AS extra,
        m.guid AS guid
FROM taggings t
INNER JOIN metadata_items m ON m.id=t.metadata_item_id
WHERE t.tag_id=$tagId`;

        if (sectionId !== -1) {
            query += ` AND m.library_section_id=$sectionId`;
            params.sectionId = sectionId;
        }

        /** @type {BackupRow[]} */
        const markers = PlexQueries.database().all(query, params);

        // Note: some markers might overlap with each other for the same GUID.
        //       This is okay, since our import method should handle it gracefully.

        const txn = new TransactionBuilder(db);
        const nullOrUndefined = (...ms) => {
            for (const m of ms) {
                if (m === null || m === undefined) {
                    return true;
                }
            }

            return false;
        };

        for (const marker of markers) {
            // TODO: Update the schema to add user_created instead of this current disconnect.
            let modifiedAt = MarkerEditCache.getModifiedAt(marker.id);
            if (modifiedAt === null && MarkerEditCache.getUserCreated(marker.id)) {
                modifiedAt = -marker.created_at;
            }

            // Note that extra_data isn't required, as commercial markers don't have any.
            if (!marker || !marker.marker_type || nullOrUndefined(marker.start, marker.end, marker.created_at, marker.guid)) {
                Log.warn(marker, `Found invalid marker, cannot export`);
                continue;
            }

            txn.addStatement(
                `INSERT INTO markers
                    (marker_type, start, end, modified_at, created_at, extra, guid) VALUES
                    ($markerType, $start, $end, $modifiedAt, $createdAt, $extra, $guid)`,
                {
                    markerType : marker.marker_type,
                    start : marker.start,
                    end : marker.end,
                    modifiedAt : modifiedAt,
                    createdAt : marker.created_at,
                    extra : marker.extra ?? '',
                    guid : marker.guid,
                });
        }

        Log.info(`Adding ${txn.statementCount()} markers to database export.`);
        txn.exec();
    }

    /**
     * @param {ParsedFormField} database
     * @param {number} sectionId
     * @param {number} resolveType */
    static async importDatabase(database, sectionId, resolveType) {
        if (!database.filename) {
            throw new ServerError(`importDatabase: no filename provided for database`, 400);
        }

        if (Object.keys(MarkerConflictResolution).filter(k => MarkerConflictResolution[k] === resolveType).length === 0) {
            throw new ServerError(`importDatabase: resolveType must be a MarkerConflictResolution type, found ${resolveType}`, 400);
        }

        const backupDir = join(ProjectRoot(), 'Backup', 'MarkerExports');
        mkdirSync(backupDir, { recursive : true });
        const dbData = Buffer.from(database.data, 'binary');

        // Never use the client-provided filename when writing to disk, as it could contain path traversal sequences.
        const fullPath = join(backupDir, `Import-${randomUUID()}.db`);
        writeFileSync(fullPath, dbData);

        /** Tracks whether we've started writing to the Plex database. */
        const importState = { restoreStarted : false };
        let stats;
        try {
            stats = DatabaseImportExport.#doImport(fullPath, sectionId, resolveType, importState);
        } catch (err) {
            // Earlier libraries (or part of the failed one) may have already been written to the Plex
            // database, so make sure our caches reflect that instead of waiting for a restart.
            if (importState.restoreStarted) {
                try {
                    await DatabaseImportExport.#rebuildCaches();
                } catch (rebuildErr) {
                    Log.error(rebuildErr.message, 'Unable to rebuild caches after a failed import');
                }
            }

            throw err;
        } finally {
            // Try to delete the temporarily uploaded file, even if the import failed. Not a big deal if we can't though
            try {
                rmSync(fullPath);
            } catch (err) {
                Log.warn(err.message, `Unable to clean up uploaded database file`);
            }
        }

        await DatabaseImportExport.#rebuildCaches();
        return stats;
    }

    /**
     * Instead of trying to properly adjust everything after an import, rebuild necessary caches from
     * scratch, since this shouldn't be a common action, so efficiency isn't super important. */
    static async #rebuildCaches() {
        await Promise.all([
            waitForServerEvent(
                ServerEvents.ReloadMarkerStats, Config.extendedMarkerStats(), PlexQueries.database(), PlexQueries.markerTagId()),
            waitForServerEvent(ServerEvents.RebuildPurgedCache)]);
    }

    /**
     * Create the error to surface when importing markers into a library fails. If other markers have
     * already been written to the Plex database, make it clear that the import wasn't a no-op.
     * @param {Error} err The original error.
     * @param {number} failedSection The library that failed to import.
     * @param {number[]} importedSections The libraries that were successfully imported.
     * @param {boolean} failedAfterRestore Whether the failed library's markers were written before the failure. */
    static #importError(err, failedSection, importedSections, failedAfterRestore) {
        if (importedSections.length === 0 && !failedAfterRestore) {
            return err;
        }

        /** @type {{[sectionId: number]: string}} */
        const names = {};
        try {
            for (const library of PlexQueries.getLibraries()) {
                names[library.id] = `"${library.name}"`;
            }
        } catch (libraryErr) {
            Log.warn(libraryErr.message, 'Unable to retrieve library names for import error');
        }

        const libraryName = id => names[id] ?? `library ${id}`;
        let message = `Marker import was only partially applied. `;
        if (importedSections.length > 0) {
            message += `Markers were imported into ${importedSections.map(libraryName).join(', ')}, but `;
        }

        message += `importing markers into ${libraryName(failedSection)} failed`;
        if (failedAfterRestore) {
            message += ` after its markers were written to the Plex database`;
        }

        const serverError = ServerError.FromDbError(err);
        return new ServerError(`${message}: ${err.message}`, serverError.code);
    }

    /**
     * Determine whether the given row from an imported database is a valid marker. The uploaded
     * database controls its own schema, so we can't assume anything about the types of its values.
     * @param {BackupRow} row */
    static #validBackupRow(row) {
        const integerOrNull = n => n === null || Number.isInteger(n);
        return supportedMarkerType(row.marker_type)
            && Number.isInteger(row.start)
            && Number.isInteger(row.end)
            && row.start >= 0
            && row.start < row.end
            && integerOrNull(row.created_at)
            && integerOrNull(row.modified_at)
            && (row.extra === null || typeof row.extra === 'string');
    }

    /**
     * Read the newly uploaded database file and attempt to import its markers into this section (or server)
     * @param {string} importedFile Full path to the uploaded database file.
     * @param {number} sectionId Section ID to apply markers to. -1 to apply server-wide
     * @param {number} resolveType The MarkerConflictResolution type
     * @param {{ restoreStarted: boolean }} importState Set when we start writing to the Plex database. */
    static #doImport(importedFile, sectionId, resolveType, importState) {
        let db;
        try {
            db = SqliteDatabase.OpenDatabase(importedFile, false /*allowCreate*/);
            let row = db.get('SELECT version FROM schema_version;');
            if (row.version > CurrentSchemaVersion) {
                throw new ServerError('Database was created with a newer version of this application, cannot continue.', 400);
            }

            row = db.get('SELECT * from markers LIMIT 1;');
            if (!row) {
                throw new ServerError('Database does not have any markers to import!', 400);
            }
        } catch (err) {
            Log.error(err);

            // Make sure we don't hold on to the file, otherwise it can't be cleaned up (at least on Windows).
            try {
                db?.close();
            } catch (closeErr) {
                Log.warn(closeErr.message, 'Unable to close invalid import database');
            }

            if (err instanceof ServerError && err.code >= 400 && err.code < 500) {
                throw err;
            }

            throw new ServerError('Unable to read imported database. Are you sure it was created by this application?', 400);
        }

        // We've verified our data seems correct. Now grab all of them and
        // transform them into something that bulkRestore can reason with.
        /** @type {BackupRow[]} */
        const backupMarkers = db.all('SELECT * FROM markers;');
        db.close(); // We don't need this once we've read all rows.

        /** @type {{[guid: string]: BackupRow[]}} */
        const backupGuidMap = {};
        for (const backupMarker of backupMarkers) {
            (backupGuidMap[backupMarker.guid] ??= []).push(backupMarker);
        }

        /** @type {DbDictParameters} */
        const params = {};
        let allMedia =
`SELECT
    base.id AS id,
    (CASE WHEN season.id IS NULL THEN -1 ELSE season.id END) AS season_id,
    (CASE WHEN season.id IS NULL THEN -1 ELSE season.parent_id END) AS show_id,
    base.guid AS guid,
    base.library_section_id AS section_id,
    base.metadata_type AS metadata_type
FROM metadata_items base
LEFT JOIN metadata_items season ON base.parent_id=season.id
WHERE (base.metadata_type=1 OR base.metadata_type=4)`;

        if (sectionId !== -1) {
            allMedia += ' AND base.library_section_id=$sectionId';
            params.sectionId = sectionId;
        }

        allMedia += ';';

        let invalidRows = 0;

        /**
         * Add the valid markers of the given backup rows to the given map of items to restore.
         * @param {BackupRow[]} backupRows
         * @param {MinimalBaseItem} baseItem Not actually a MarkerQueryResult, but close
         * @param {{[baseId: number]: MarkerAction[]}} items */
        const addMarkerActions = (backupRows, baseItem, items) => {
            const markerActions = [];
            for (const backupRow of backupRows) {
                if (!DatabaseImportExport.#validBackupRow(backupRow)) {
                    Log.warn(backupRow, `Not importing invalid marker`);
                    ++invalidRows;
                    continue;
                }

                markerActions.push({
                    marker_type : backupRow.marker_type,
                    final : backupRow.extra?.includes('%3Afinal=1') ? 1 : 0,
                    start : backupRow.start,
                    end : backupRow.end,
                    modified_at : backupRow.modified_at === null ? null : Math.abs(backupRow.modified_at),
                    created_at : backupRow.created_at ?? undefined, // undefined will use the current time.
                    extra_data : backupRow.extra,
                    user_created : backupRow.modified_at < 0,
                    parent_guid : backupRow.guid,
                    parent_id : baseItem.id,
                    season_id : baseItem.season_id,
                    show_id : baseItem.show_id,
                    section_id : baseItem.section_id,
                });
            }

            if (markerActions.length > 0) {
                items[baseItem.id] = markerActions;
            }
        };

        // For each section, go through all items and check to see if its guid matches one from the imported DB.
        // If it does, create a mapping the Plex DB's metadata id to the markers associated with that guid.
        // Note that this means multiple individual items can match to the same set of markers, e.g. the same
        // movies/episodes across different episodes, or split apart items (that don't use Editions).

        /** @type {{[sectionId: number]: {sectionType: number, items : {[baseId: number]: MarkerAction[]}}}} */
        const sectionsToUpdate = {};
        /** @type {MinimalBaseItem[]} */
        const plexItems = PlexQueries.database().all(allMedia, params);
        for (const item of plexItems) {
            if (!sectionsToUpdate[item.section_id]) {
                sectionsToUpdate[item.section_id] = {
                    sectionType : item.metadata_type === MetadataType.Movie ? MetadataType.Movie : MetadataType.Show,
                    items : {},
                };
            }

            if (backupGuidMap[item.guid]) {
                addMarkerActions(backupGuidMap[item.guid], item, sectionsToUpdate[item.section_id].items);
            }
        }

        const stats = {
            added : 0,
            identical : 0,
            deleted : 0,
            modified : 0,
            ignored : invalidRows,
        };

        /** @type {number[]} Libraries whose markers were successfully imported. */
        const importedSections = [];
        for (const [sectionIdToUpdate, sectionInfo] of Object.entries(sectionsToUpdate)) {
            const itemsToUpdate = Object.keys(sectionInfo.items).length;
            if (itemsToUpdate === 0) {
                Log.verbose(`Ignoring section ${sectionIdToUpdate}, no relevant items.`);
                continue;
            }

            Log.info(`Attempting to restore markers for ${itemsToUpdate} items in section ${sectionIdToUpdate}`);
            importState.restoreStarted = true;
            let restored = false;
            try {
                const restoredMarkerData = PlexQueries.bulkRestore(
                    sectionInfo.items,
                    parseInt(sectionIdToUpdate),
                    sectionInfo.sectionType,
                    resolveType);
                restored = true;

                // Add changed markers to the backup database. While we'll clear out the BackupManager after this
                // action, we still want the database to know about these changes so they can be restored if needed.
                BackupManager.recordAdds(restoredMarkerData.newMarkers.map(x => new MarkerData(x)));
                BackupManager.recordDeletes(restoredMarkerData.deletedMarkers.map(x => new MarkerData(x)));
                /** @type {OldMarkerTimings} */
                const oldMarkerTimings = {};
                /** @type {MarkerData[]} */
                const editedMarkers = [];
                // Copied from MarkerBackupManager. Can this be shared?
                for (const mod of restoredMarkerData.modifiedMarkers) {
                    const edited = mod.marker;
                    const newData = mod.newData;
                    oldMarkerTimings[edited.id] = { start : edited.start, end : edited.end };
                    edited.start = newData.newStart;
                    edited.end = newData.newEnd;
                    edited.modified_date = newData.newModified;
                    edited.marker_type = newData.newType;
                    edited.final = newData.newFinal;
                    editedMarkers.push(new MarkerData(edited));
                }

                BackupManager.recordEdits(editedMarkers, oldMarkerTimings);

                stats.added += restoredMarkerData.newMarkers.length;
                stats.identical += restoredMarkerData.identicalMarkers.length;
                stats.deleted += restoredMarkerData.deletedMarkers.length;
                stats.modified += restoredMarkerData.modifiedMarkers.length;
                stats.ignored += restoredMarkerData.ignoredActions.length;
            } catch (err) {
                throw DatabaseImportExport.#importError(err, parseInt(sectionIdToUpdate), importedSections, restored);
            }

            importedSections.push(parseInt(sectionIdToUpdate));
        }

        const ll = (k, v) => `\n\t\t${k}: ${v}`;
        Log.info(`Successfully imported markers:` +
            ll('Markers imported', stats.added) +
            ll('Existing markers deleted (overwrite)', stats.deleted) +
            ll('Existing markers modified (merged)', stats.modified) +
            ll('Ignored imports', stats.ignored));

        return stats;
    }

    /**
     * On server close, clear out any exported/imported databases that are still lying around, if we can.
     * @param {boolean} fullShutdown */
    static Close(fullShutdown) {
        if (!fullShutdown) {
            // We can wait until server shutdown to clean everything up
            return;
        }

        const tempRoot = join(ProjectRoot(), 'Backup', 'MarkerExports');
        if (!existsSync(tempRoot)) {
            Log.verbose('No database files to clean up.');
            return;
        }

        try {
            rmSync(tempRoot, { recursive : true, force : true });
            Log.verbose('Successfully removed cached databases.');
        } catch (err) {
            Log.warn(err.message, 'Failed to clear cached databases.');
        }
    }
}

/**
 * Register POST handlers related to custom marker database import/export. */
export function registerImportExportCommands() {
    registerCommand(PostCommands.ImportDb,
        q => DatabaseImportExport.importDatabase(q.fr('database'), q.fi('sectionId'), q.fi('resolveType')));
}
