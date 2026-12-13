import { Config, MarkerEditorConfig } from '../Config/MarkerEditorConfig.js';
import { DetachedBaselineTable, DetachedSession } from '../DetachedSession.js';
import { GetServerState, ServerState } from '../ServerState.js';
import { ServerEvents, waitForServerEvent } from '../ServerEvents.js';

import { BackupManager, MarkerOp } from '../MarkerBackupManager.js';
import { ContextualLog } from '../../Shared/ConsoleLog.js';
import { DetachedConflictResolution } from '../../Shared/PlexTypes.js';
import LegacyMarkerBreakdown from '../LegacyMarkerBreakdown.js';
import { MarkerCache } from '../MarkerCacheManager.js';
import { markerTypeName } from '../../Shared/MarkerType.js';
import { MediaAnalysisWriter } from '../MediaAnalysisWriter.js';
import { PlexQueries } from '../PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { registerCommand } from './PostCommand.js';

import ServerError from '../ServerError.js';
import SqliteDatabase from '../SqliteDatabase.js';

/** @typedef {!import('express').Response} ExpressResponse */
/** @typedef {!import('../../Shared/PlexTypes').DetachedCommitConflict} DetachedCommitConflict */
/** @typedef {!import('../../Shared/PlexTypes').DetachedPendingChange} DetachedPendingChange */
/** @typedef {!import('../../Shared/PlexTypes').DetachedPendingSectionGroup} DetachedPendingSectionGroup */

/**
 * A marker row, from either the taggings table or the detached baseline table.
 * @typedef {{
 *  id: number,
 *  parentId: number,
 *  index: number,
 *  markerType: string,
 *  start: number,
 *  end: number,
 *  thumbUrl: string|null,
 *  createdAt: number,
 *  extraData: string|null,
 * }} MarkerRow
 *
 * A single marker that differs between the session-start baseline and the fork.
 * @typedef {{
 *  markerId: number,
 *  operation: 'add'|'edit'|'delete',
 *  baseline: MarkerRow|null,
 *  fork: MarkerRow|null,
 *  parentId: number,
 * }} MarkerChange
 *
 * The set of live database operations required to commit a single item.
 * @typedef {{
 *  parentId: number,
 *  conflict: boolean,
 *  alreadyApplied: boolean,
 *  deletes: number[],
 *  updates: MarkerRow[],
 *  inserts: MarkerRow[],
 *  adopted: {[forkId: number]: number},
 * }} ParentCommitPlan
 */

const Log = ContextualLog.Create('DetachedCommands');

/**
 * Select the columns that make up a MarkerRow from the given table alias.
 * @param {string} alias */
const markerColumns = alias =>
    `${alias}.id AS id, ${alias}.metadata_item_id AS parent_id, ${alias}.\`index\` AS marker_index, ${alias}.text AS text, ` +
    `${alias}.time_offset AS time_offset, ${alias}.end_time_offset AS end_time_offset, ${alias}.thumb_url AS thumb_url, ` +
    `${alias}.created_at AS created_at, ${alias}.extra_data AS extra_data`;

/** Condition that's true if the baseline row (b) and fork row (f) don't represent the same marker state. */
const MarkerDiffCondition = `
    f.id IS NULL
    OR f.metadata_item_id<>b.metadata_item_id
    OR f.text IS NOT b.text
    OR f.time_offset IS NOT b.time_offset
    OR f.end_time_offset IS NOT b.end_time_offset
    OR IFNULL(f.extra_data, '')<>IFNULL(b.extra_data, '')`;

const SelectPendingItemContextByParentId = `
SELECT base.id AS parent_id,
       base.title AS base_title,
       base.metadata_type AS metadata_type,
       base.year AS movie_year,
       base.\`index\` AS episode_index,
       season.\`index\` AS season_index,
       season.title AS season_title,
       show.id AS show_id,
       show.title AS show_title,
       section.id AS section_id,
       section.name AS section_name,
       section.section_type AS section_type
FROM metadata_items base
LEFT JOIN metadata_items season ON base.parent_id=season.id
LEFT JOIN metadata_items show ON season.parent_id=show.id
LEFT JOIN library_sections section ON section.id=base.library_section_id
WHERE base.id=?;`;

const InsertMarkerWithId = `
INSERT INTO taggings
    (id, metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
VALUES
    (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`;

const InsertMarkerWithoutId = `
INSERT INTO taggings
    (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
VALUES
    (?, ?, ?, ?, ?, ?, ?, ?, ?);`;

function assertRunningState(action) {
    if (GetServerState() !== ServerState.Running) {
        throw new ServerError(`Server must be running to ${action}.`, 400);
    }
}

function assertDetachedActive(action) {
    if (!DetachedSession.active()) {
        throw new ServerError(`Detached mode is not active, cannot ${action}.`, 400);
    }
}

function isBusyError(err) {
    const code = err?.sqliteCode ?? err?.code;
    return code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT' || code === 'SQLITE_LOCKED';
}

/**
 * Convert a raw database row (see markerColumns) to a MarkerRow. Nullable columns are kept as-is, since
 * they're written back to the database, and Plex leaves some of them NULL (e.g. extra_data for ads).
 * @param {any} row
 * @returns {MarkerRow} */
function toMarkerRow(row) {
    return {
        id : row.id,
        parentId : row.parent_id,
        index : row.marker_index,
        markerType : row.text,
        start : row.time_offset,
        end : row.end_time_offset,
        thumbUrl : row.thumb_url,
        createdAt : row.created_at,
        extraData : row.extra_data,
    };
}

/** @param {MarkerRow} marker */
const isFinal = marker => (marker.extraData ?? '').includes('final=1');

/**
 * Whether two markers have the same user-visible content (ignoring id, index, and timestamps).
 * @param {MarkerRow} left
 * @param {MarkerRow} right */
function sameContent(left, right) {
    return left.parentId === right.parentId
        && left.markerType === right.markerType
        && left.start === right.start
        && left.end === right.end
        && (left.extraData ?? '') === (right.extraData ?? ''); // Same as MarkerDiffCondition, NULL and '' are equivalent.
}

/**
 * Whether two sets of markers are identical, including their ids.
 * @param {MarkerRow[]} left
 * @param {MarkerRow[]} right */
function sameMarkerSet(left, right) {
    if (left.length !== right.length) {
        return false;
    }

    const rightById = new Map(right.map(marker => [marker.id, marker]));
    return left.every(marker => rightById.has(marker.id) && sameContent(marker, rightById.get(marker.id)));
}

/**
 * Whether two sets of markers have the same content, ignoring ids.
 * @param {MarkerRow[]} left
 * @param {MarkerRow[]} right */
function sameMarkerContent(left, right) {
    if (left.length !== right.length) {
        return false;
    }

    const remaining = [...right];
    for (const marker of left) {
        const match = remaining.findIndex(other => sameContent(marker, other));
        if (match === -1) {
            return false;
        }

        remaining.splice(match, 1);
    }

    return true;
}

/**
 * Get the database connection for the fork. In detached mode, our main database connection is the fork.
 * @returns {SqliteDatabase} */
function forkDatabase() {
    const db = PlexQueries.database();
    if (!db) {
        throw new ServerError('Detached database is not available.', 500);
    }

    return db;
}

/**
 * Make sure the fork has a baseline table. Sessions started before baselines existed don't have one,
 * so build one from the live database. This is accurate as long as Plex hasn't modified any markers
 * since the session started, and is the same assumption the previous commit logic made.
 * @param {SqliteDatabase} forkDb
 * @param {number} tagId */
function ensureBaseline(forkDb, tagId) {
    const exists = forkDb.get(`SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?;`, [DetachedBaselineTable]);
    if (exists) {
        return;
    }

    Log.warn('Detached session was started by an older version and has no marker baseline. Building one from the live database.');
    const liveDb = SqliteDatabase.OpenDatabase(DetachedSession.liveDatabasePath(), false /*allowCreate*/, { readonly : true });
    try {
        const liveRows = liveDb.all(
            `SELECT id, metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data
             FROM taggings WHERE tag_id=?;`, [tagId]);
        forkDb.exec('BEGIN IMMEDIATE TRANSACTION;');
        try {
            forkDb.exec(`CREATE TABLE ${DetachedBaselineTable} AS
                SELECT id, metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data
                FROM taggings WHERE 0;`);
            const insert = forkDb.prepare(`INSERT INTO ${DetachedBaselineTable} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`);
            for (const row of liveRows) {
                forkDb.runPrepared(insert, Object.values(row));
            }

            forkDb.exec(`CREATE UNIQUE INDEX ${DetachedBaselineTable}_id ON ${DetachedBaselineTable} (id);`);
            forkDb.exec(`CREATE INDEX ${DetachedBaselineTable}_parent ON ${DetachedBaselineTable} (metadata_item_id);`);
            forkDb.exec('COMMIT TRANSACTION;');
        } catch (err) {
            forkDb.rollbackIfActive();
            throw err;
        }
    } finally {
        liveDb.close();
    }
}

/**
 * Determine every marker that differs between the start of the session and now, by comparing the fork's
 * markers against the baseline snapshot. Unlike replaying backup actions, this captures every change made
 * to the fork, regardless of how it was made.
 * @param {SqliteDatabase} forkDb
 * @param {number} tagId
 * @returns {MarkerChange[]} */
function computeMarkerChanges(forkDb, tagId) {
    ensureBaseline(forkDb, tagId);

    // Baseline markers that were deleted or modified.
    const changedRows = forkDb.all(`
SELECT ${markerColumns('b')},
       f.id AS f_id, f.metadata_item_id AS f_parent_id, f.\`index\` AS f_marker_index, f.text AS f_text,
       f.time_offset AS f_time_offset, f.end_time_offset AS f_end_time_offset, f.thumb_url AS f_thumb_url,
       f.created_at AS f_created_at, f.extra_data AS f_extra_data
FROM ${DetachedBaselineTable} b
LEFT JOIN taggings f ON f.id=b.id AND f.tag_id=b.tag_id
WHERE ${MarkerDiffCondition};`);

    // Markers that didn't exist at the start of the session.
    const addedRows = forkDb.all(`
SELECT ${markerColumns('f')}
FROM taggings f
WHERE f.tag_id=? AND NOT EXISTS (SELECT 1 FROM ${DetachedBaselineTable} b WHERE b.id=f.id);`, [tagId]);

    /** @type {MarkerChange[]} */
    const changes = [];
    for (const row of changedRows) {
        const baseline = toMarkerRow(row);
        const fork = row.f_id !== null && toMarkerRow({
            id : row.f_id,
            parent_id : row.f_parent_id,
            marker_index : row.f_marker_index,
            text : row.f_text,
            time_offset : row.f_time_offset,
            end_time_offset : row.f_end_time_offset,
            thumb_url : row.f_thumb_url,
            created_at : row.f_created_at,
            extra_data : row.f_extra_data,
        });

        if (fork && fork.parentId === baseline.parentId) {
            changes.push(markerChange('edit', baseline, fork));
        } else {
            changes.push(markerChange('delete', baseline, null));
            if (fork) {
                // The id was reused for a marker on a different item. Treat as a separate delete and add.
                changes.push(markerChange('add', null, fork));
            }
        }
    }

    for (const row of addedRows) {
        changes.push(markerChange('add', null, toMarkerRow(row)));
    }

    return changes;
}

/**
 * @param {'add'|'edit'|'delete'} operation
 * @param {MarkerRow|null} baseline
 * @param {MarkerRow|null} fork
 * @returns {MarkerChange} */
function markerChange(operation, baseline, fork) {
    const marker = fork || baseline;
    return { markerId : marker.id, operation : operation, baseline : baseline, fork : fork, parentId : marker.parentId };
}

/**
 * @param {MarkerChange[]} changes
 * @returns {Map<number, MarkerChange[]>} */
function groupChangesByParent(changes) {
    /** @type {Map<number, MarkerChange[]>} */
    const byParent = new Map();
    for (const change of changes) {
        if (!byParent.has(change.parentId)) {
            byParent.set(change.parentId, []);
        }

        byParent.get(change.parentId).push(change);
    }

    return byParent;
}

/**
 * @param {Map<number, any>} contextCache
 * @param {SqliteDatabase} contextDb
 * @param {number} parentId */
function contextForParent(contextCache, contextDb, parentId) {
    if (!contextCache.has(parentId)) {
        contextCache.set(parentId, contextDb.get(SelectPendingItemContextByParentId, [parentId]));
    }

    return contextCache.get(parentId);
}

/**
 * @param {MarkerChange} change
 * @param {any} context
 * @returns {DetachedPendingChange} */
function pendingRowFromChange(change, context) {
    // For deletes, show what was deleted. Otherwise, show the marker's current state.
    const display = change.fork ?? change.baseline;
    const previous = change.operation === 'edit' ? change.baseline : null;
    return {
        markerId : change.markerId,
        operation : change.operation,
        markerType : display.markerType,
        start : display.start,
        end : display.end,
        final : isFinal(display),
        oldMarkerType : previous?.markerType ?? null,
        oldStart : previous?.start ?? null,
        oldEnd : previous?.end ?? null,
        createdAt : display.createdAt,
        parentId : change.parentId,
        ...mediaFields(change.parentId, context),
    };
}

/**
 * Library/show/movie/episode fields used to group and label a pending change or conflict.
 * @param {number} parentId
 * @param {any} context Result of SelectPendingItemContextByParentId, if available. */
function mediaFields(parentId, context) {
    // The item might not exist in the fork anymore, in which case we don't have any context.
    const item = {
        section_type : context?.show_id ? 2 : 1,
        section_id : -1,
        section_name : 'Unknown Library',
        base_title : `Item ${parentId}`,
        show_title : `Item ${parentId}`,
        show_id : parentId,
        movie_year : null,
        episode_index : null,
        season_index : null,
        ...Object.fromEntries(Object.entries(context || {}).filter(([_, value]) => value !== null && value !== undefined)),
    };

    const isTv = item.section_type === 2;
    return {
        sectionId : item.section_id,
        sectionName : item.section_name,
        sectionType : item.section_type,
        mediaId : isTv ? item.show_id : parentId,
        mediaTitle : isTv ? item.show_title : item.base_title,
        mediaYear : isTv ? null : item.movie_year,
        episodeIndex : isTv ? item.episode_index : null,
        seasonIndex : isTv ? item.season_index : null,
        episodeTitle : isTv ? (context?.base_title || null) : null,
    };
}

/**
 * Group pending change rows by library section and show/movie, sorted for display.
 * @param {DetachedPendingChange[]} rows
 * @returns {DetachedPendingSectionGroup[]} */
function groupPendingChangeRows(rows) {
    const sectionMap = new Map();
    for (const row of rows) {
        if (!sectionMap.has(row.sectionId)) {
            sectionMap.set(row.sectionId, {
                sectionId : row.sectionId, sectionName : row.sectionName, sectionType : row.sectionType, media : new Map() });
        }

        const section = sectionMap.get(row.sectionId);
        if (!section.media.has(row.mediaId)) {
            section.media.set(row.mediaId, { mediaId : row.mediaId, mediaTitle : row.mediaTitle, mediaYear : row.mediaYear, rows : [] });
        }

        section.media.get(row.mediaId).rows.push(row);
    }

    const byTitle = (left, right, key) => left[key].localeCompare(right[key], 'en', { sensitivity : 'base' });
    const byEpisodeThenStart = (left, right) =>
        ((left.seasonIndex ?? 0) - (right.seasonIndex ?? 0))
        || ((left.episodeIndex ?? 0) - (right.episodeIndex ?? 0))
        || (left.start - right.start)
        || (left.markerId - right.markerId);

    return [...sectionMap.values()]
        .sort((left, right) => byTitle(left, right, 'sectionName'))
        .map(section => ({
            sectionId : section.sectionId,
            sectionName : section.sectionName,
            sectionType : section.sectionType,
            media : [...section.media.values()]
                .sort((left, right) => byTitle(left, right, 'mediaTitle'))
                .map(media => ({ ...media, rows : media.rows.sort(byEpisodeThenStart) })),
        }));
}

/**
 * Renumber marker `index` values for the given item so they're contiguous and ordered by
 * start time, mirroring PlexQueries.reindex, but for an arbitrary database connection.
 * @param {SqliteDatabase} db
 * @param {number} tagId
 * @param {number} parentId */
function reindexMarkers(db, tagId, parentId) {
    const rows = db.all('SELECT id, `index` AS marker_index FROM taggings WHERE metadata_item_id=? AND tag_id=? ORDER BY time_offset, id;',
        [parentId, tagId]);
    rows.forEach((row, index) => {
        if (row.marker_index !== index) {
            db.run('UPDATE taggings SET `index`=? WHERE id=?;', [index, row.id]);
        }
    });
}

/**
 * Rewrite media_parts.extra_data for the given item to match its current markers, if enabled.
 * Mirrors what PlexQueries does when markers are edited normally.
 * @param {SqliteDatabase} db
 * @param {number} tagId
 * @param {number} parentId */
function rewriteExtraData(db, tagId, parentId) {
    if (!PlexQueries.shouldWriteExtraData()) {
        return;
    }

    const markers = db.all(`SELECT ${markerColumns('t')} FROM taggings t WHERE t.metadata_item_id=? AND t.tag_id=?;`, [parentId, tagId])
        .map(toMarkerRow)
        .map(marker => ({ marker_type : marker.markerType, start : marker.start, end : marker.end, final : isFinal(marker) ? 1 : 0 }));

    for (const extraData of new MediaAnalysisWriter(parentId, db).getExtraData(markers)) {
        db.run(extraData.query, extraData.parameters);
    }
}

/**
 * @param {SqliteDatabase} db
 * @param {number} tagId
 * @param {number} parentId
 * @param {string} [table='taggings']
 * @returns {MarkerRow[]} */
function markersForParent(db, tagId, parentId, table='taggings') {
    return db.all(`SELECT ${markerColumns('t')} FROM ${table} t WHERE t.metadata_item_id=? AND t.tag_id=?;`, [parentId, tagId])
        .map(toMarkerRow);
}

/**
 * Determine what needs to happen in the live database to commit the given item.
 *
 * If live still matches the session-start baseline, the live markers are replaced with the fork's.
 * Otherwise something else (most likely Plex) changed this item's markers during the session, which
 * is a conflict, and is resolved based on `resolution`:
 *  * Overwrite: replace live markers with the fork's, same as the non-conflicting case.
 *  * Merge: apply each individual staged change on top of what's currently in live, so changes made
 *           in live (e.g. newly detected credits) are kept.
 * @param {SqliteDatabase} liveDb
 * @param {SqliteDatabase} forkDb
 * @param {number} tagId
 * @param {number} parentId
 * @param {MarkerChange[]} parentChanges
 * @param {string} resolution
 * @returns {ParentCommitPlan} */
function planParentCommit(liveDb, forkDb, tagId, parentId, parentChanges, resolution) {
    const liveRows = markersForParent(liveDb, tagId, parentId);
    const forkRows = markersForParent(forkDb, tagId, parentId);
    const baselineRows = markersForParent(forkDb, tagId, parentId, DetachedBaselineTable);

    /** @type {ParentCommitPlan} */
    const plan = {
        parentId : parentId, conflict : false, alreadyApplied : false, deletes : [], updates : [], inserts : [], adopted : {} };

    plan.conflict = !sameMarkerSet(liveRows, baselineRows);

    const liveById = new Map(liveRows.map(row => [row.id, row]));
    const forkById = new Map(forkRows.map(row => [row.id, row]));
    const sameInLive = row => liveById.has(row.id) && sameContent(row, liveById.get(row.id));
    const sameInFork = row => forkById.has(row.id) && sameContent(row, forkById.get(row.id));

    // Markers that only exist in live. Staged edits/deletes don't count, since those markers are about to change.
    const changedIds = new Set(parentChanges.filter(change => change.operation !== 'add').map(change => change.markerId));
    const liveOnlyRows = liveRows.filter(row => !changedIds.has(row.id) && !sameInFork(row));

    // If an identical marker is already in live for the given staged add, use it instead of adding a duplicate. This can
    // happen if Plex added the same marker, or if we're retrying a commit that was interrupted.
    const useLiveMarker = marker => {
        if (sameInLive(marker)) {
            return true;
        }

        const match = liveOnlyRows.findIndex(row => sameContent(row, marker));
        if (match === -1) {
            return false;
        }

        // Remove the match, since a live marker can only take the place of a single staged one.
        plan.adopted[marker.id] = liveOnlyRows.splice(match, 1)[0].id;
        return true;
    };

    // Live already has exactly what we want (e.g. we're retrying a commit that was interrupted), nothing to do.
    // If live still matches the baseline then nothing has been applied, and identical content just means that
    // markers were replaced with identical ones. Those still need to be committed, since their ids are different.
    // The same goes for any edited or deleted markers that haven't changed in live.
    const changesPending = liveRows.some(row => changedIds.has(row.id) && !sameInFork(row));
    if (plan.conflict && !changesPending && sameMarkerContent(liveRows, forkRows)) {
        // Added and edited markers might have a different id in live (e.g. an edited marker that was deleted
        // in live had to be added back with a new id), so make sure backup actions follow them.
        plan.alreadyApplied = true;
        parentChanges.filter(change => change.fork).forEach(change => useLiveMarker(change.fork));
        return plan;
    }

    if (plan.conflict && resolution === DetachedConflictResolution.Overwrite) {
        // Make live look exactly like the fork, touching as few rows as possible.
        const forkIds = new Set(forkRows.map(row => row.id));
        plan.deletes = liveRows.filter(row => !forkIds.has(row.id)).map(row => row.id);
        for (const row of forkRows) {
            const liveRow = liveById.get(row.id);
            if (!liveRow) {
                plan.inserts.push(row);
            } else if (!sameContent(liveRow, row)) {
                plan.updates.push(row);
            }
        }

        return plan;
    }

    // No conflict (live still matches the baseline, so this is equivalent to copying the fork), or merging
    // with changes made in live: apply each staged change individually.
    for (const change of parentChanges) {
        switch (change.operation) {
            case 'delete':
                if (liveById.has(change.markerId)) {
                    plan.deletes.push(change.markerId);
                }
                break;
            case 'edit':
                if (liveById.has(change.markerId)) {
                    plan.updates.push(change.fork);
                } else if (!useLiveMarker(change.fork)) {
                    // The marker we edited no longer exists in live, so add our version of it.
                    plan.inserts.push(change.fork);
                }
                break;
            case 'add':
                if (!useLiveMarker(change.fork)) {
                    plan.inserts.push(change.fork);
                }
                break;
        }
    }

    return plan;
}

/**
 * Apply a commit plan to the live database. Must be called inside a transaction.
 * @param {SqliteDatabase} liveDb
 * @param {number} tagId
 * @param {ParentCommitPlan} plan
 * @param {{[oldId: number]: number}} markerIdMap Populated with any markers that couldn't keep their id. */
function applyParentCommit(liveDb, tagId, plan, markerIdMap) {
    for (const id of plan.deletes) {
        liveDb.run('DELETE FROM taggings WHERE id=? AND tag_id=?;', [id, tagId]);
    }

    for (const marker of plan.updates) {
        liveDb.run('UPDATE taggings SET text=?, time_offset=?, end_time_offset=?, extra_data=? WHERE id=? AND tag_id=?;',
            [marker.markerType, marker.start, marker.end, marker.extraData, marker.id, tagId]);
    }

    for (const marker of plan.inserts) {
        const values = [plan.parentId, tagId, marker.index, marker.markerType, marker.start, marker.end,
            marker.thumbUrl, marker.createdAt, marker.extraData];

        // Keep the marker's id if we can, since backup actions reference it. If something else in live is
        // using it (taggings ids are shared with all other tags), let SQLite pick a new one and remap it.
        if (liveDb.get('SELECT 1 AS found FROM taggings WHERE id=?;', [marker.id])) {
            liveDb.run(InsertMarkerWithoutId, values);
            markerIdMap[marker.id] = liveDb.get('SELECT last_insert_rowid() AS id;').id;
        } else {
            liveDb.run(InsertMarkerWithId, [marker.id, ...values]);
        }
    }

    reindexMarkers(liveDb, tagId, plan.parentId);
    rewriteExtraData(liveDb, tagId, plan.parentId);
}

/**
 * Open the live database and run the given operation, translating busy errors into something actionable.
 * @template T
 * @param {boolean} readonly
 * @param {(liveDb: SqliteDatabase) => T} operation
 * @returns {T} */
function withLiveDatabase(readonly, operation) {
    const livePath = DetachedSession.liveDatabasePath();
    if (!livePath) {
        throw new ServerError('Detached mode state is invalid, cannot access the live database.', 500);
    }

    const liveDb = SqliteDatabase.OpenDatabase(livePath, false /*allowCreate*/, { readonly });
    try {
        return operation(liveDb);
    } catch (err) {
        if (isBusyError(err)) {
            throw new ServerError(
                `Could not ${readonly ? 'read' : 'write to'} the Plex database. Ensure PMS is fully shut down and try again.`, 503);
        }

        throw err;
    } finally {
        liveDb.close();
    }
}

/**
 * Build the list of conflicting items for display.
 * @param {ParentCommitPlan[]} plans
 * @param {SqliteDatabase} forkDb
 * @returns {DetachedCommitConflict[]} */
function conflictsFromPlans(plans, forkDb) {
    const contextCache = new Map();
    return plans.filter(plan => plan.conflict && !plan.alreadyApplied).map(plan => {
        const media = mediaFields(plan.parentId, contextForParent(contextCache, forkDb, plan.parentId));
        return {
            parentId : plan.parentId,
            mediaTitle : media.mediaTitle,
            episodeTitle : media.episodeTitle,
            seasonIndex : media.seasonIndex,
            episodeIndex : media.episodeIndex,
            sectionName : media.sectionName,
        };
    });
}

/**
 * @param {string} resolution */
function validateResolution(resolution) {
    if (resolution === undefined || resolution === null || resolution === '') {
        return DetachedConflictResolution.Merge;
    }

    if (!Object.values(DetachedConflictResolution).includes(resolution)) {
        throw new ServerError(`Invalid conflict resolution '${resolution}'.`, 400);
    }

    return resolution;
}

/**
 * @param {boolean} includeLiveImpact Whether to compare against the live database to estimate the commit's impact.
 * @param {string} [resolution] */
function detachedCommitPreview(includeLiveImpact, resolution) {
    assertRunningState('preview detached commit');
    assertDetachedActive('preview detached commit');
    resolution = validateResolution(resolution);

    const forkDb = forkDatabase();
    const tagId = PlexQueries.markerTagId();
    const changes = computeMarkerChanges(forkDb, tagId);
    const byParent = groupChangesByParent(changes);

    const contextCache = new Map();
    const rows = changes.map(change => pendingRowFromChange(change, contextForParent(contextCache, forkDb, change.parentId)));

    const commit = {
        parentCount : 0,
        deletedMarkers : 0,
        insertedMarkers : 0,
        updatedMarkers : 0,
        potentialRemappedMarkerIds : 0,
        conflicts : [],
    };

    if (includeLiveImpact && byParent.size > 0) {
        withLiveDatabase(true /*readonly*/, liveDb => {
            const plans = [...byParent].map(([parentId, parentChanges]) =>
                planParentCommit(liveDb, forkDb, tagId, parentId, parentChanges, resolution));

            for (const plan of plans) {
                commit.potentialRemappedMarkerIds += Object.keys(plan.adopted).length;
                if (plan.alreadyApplied) {
                    continue;
                }

                ++commit.parentCount;
                commit.deletedMarkers += plan.deletes.length;
                commit.updatedMarkers += plan.updates.length;
                commit.insertedMarkers += plan.inserts.length;
                const deleted = new Set(plan.deletes);
                for (const marker of plan.inserts) {
                    if (!deleted.has(marker.id) && liveDb.get('SELECT 1 AS found FROM taggings WHERE id=?;', [marker.id])) {
                        ++commit.potentialRemappedMarkerIds;
                    }
                }
            }

            commit.conflicts = conflictsFromPlans(plans, forkDb);
        });
    }

    return {
        checkpointActionId : DetachedSession.actionCheckpoint(),
        touchedParentIds : [...byParent.keys()].sort((a, b) => a - b),
        pendingChanges : groupPendingChangeRows(rows),
        commit : commit,
        detached : DetachedSession.status(),
    };
}

/**
 * Revert a single marker in the fork to its state at the start of the session.
 * @param {number} markerId */
function detachedUndoChange(markerId) {
    assertRunningState('undo detached change');
    assertDetachedActive('undo detached change');

    if (isNaN(markerId) || markerId <= 0) {
        throw new ServerError(`Invalid marker id '${markerId}'.`, 400);
    }

    const forkDb = forkDatabase();
    const tagId = PlexQueries.markerTagId();
    ensureBaseline(forkDb, tagId);

    const baselineRow = forkDb.get(`SELECT ${markerColumns('b')} FROM ${DetachedBaselineTable} b WHERE b.id=?;`, [markerId]);
    const forkRow = forkDb.get(`SELECT ${markerColumns('f')} FROM taggings f WHERE f.id=? AND f.tag_id=?;`, [markerId, tagId]);
    const baseline = baselineRow ? toMarkerRow(baselineRow) : null;
    const fork = forkRow ? toMarkerRow(forkRow) : null;
    if ((!baseline && !fork) || (baseline && fork && sameContent(baseline, fork))) {
        throw new ServerError(`Marker ${markerId} is not a pending detached-mode change.`, 404);
    }

    let operation = 'edit';
    if (!baseline) {
        operation = 'add';
    } else if (!fork) {
        operation = 'delete';
    }

    if (baseline) {
        assertNoUndoOverlap(forkDb, tagId, baseline);
    }

    const parentIds = [...new Set([baseline?.parentId, fork?.parentId].filter(id => id !== undefined))];
    revertForkMarker(forkDb, tagId, baseline, fork, parentIds);
    syncStateAfterUndo(forkDb, markerId, operation, baseline, fork, parentIds);
    return { markerId, operation, parentIds };
}

/**
 * Ensure restoring the given baseline marker won't overlap another of the item's markers that was added or edited
 * during the session. As with regular adds and edits, markers that touch are considered to overlap. Overlap with
 * unchanged markers is allowed, since it already existed in Plex when the session started.
 * @param {SqliteDatabase} forkDb
 * @param {number} tagId
 * @param {MarkerRow} baseline */
function assertNoUndoOverlap(forkDb, tagId, baseline) {
    for (const marker of markersForParent(forkDb, tagId, baseline.parentId)) {
        if (marker.id === baseline.id || marker.end < baseline.start || marker.start > baseline.end) {
            continue;
        }

        const original = forkDb.get(`SELECT ${markerColumns('b')} FROM ${DetachedBaselineTable} b WHERE b.id=?;`, [marker.id]);
        const originalMarker = original && toMarkerRow(original);
        if (originalMarker && sameContent(originalMarker, marker)) {
            continue;
        }

        const operation = originalMarker?.parentId === marker.parentId ? 'edited' : 'added';
        const hms = ms => new Date(ms).toISOString().substring(11, 23);
        throw new ServerError(`Restoring this marker (${hms(baseline.start)}-${hms(baseline.end)}) would overlap the ${operation} ` +
            `${markerTypeName(marker.markerType)} marker ${marker.id} (${hms(marker.start)}-${hms(marker.end)}). ` +
            `Undo or move that marker first.`, 400);
    }
}

/**
 * Replace the fork's version of a marker with its baseline version (or remove it if it didn't exist).
 * @param {SqliteDatabase} forkDb
 * @param {number} tagId
 * @param {MarkerRow|null} baseline
 * @param {MarkerRow|null} fork
 * @param {number[]} parentIds */
function revertForkMarker(forkDb, tagId, baseline, fork, parentIds) {
    forkDb.exec('BEGIN IMMEDIATE TRANSACTION;');
    try {
        if (fork) {
            forkDb.run('DELETE FROM taggings WHERE id=? AND tag_id=?;', [fork.id, tagId]);
        }

        if (baseline) {
            forkDb.run(InsertMarkerWithId, [
                baseline.id, baseline.parentId, tagId, baseline.index, baseline.markerType, baseline.start, baseline.end,
                baseline.thumbUrl, baseline.createdAt, baseline.extraData]);
        }

        for (const parentId of parentIds) {
            reindexMarkers(forkDb, tagId, parentId);
            rewriteExtraData(forkDb, tagId, parentId);
        }

        forkDb.exec('COMMIT TRANSACTION;');
    } catch (err) {
        forkDb.rollbackIfActive();
        if (isBusyError(err)) {
            throw new ServerError('Could not write to the detached database. Please try again.', 503);
        }

        throw err;
    }
}

/**
 * Update backup history and in-memory caches after a marker was reverted.
 * @param {SqliteDatabase} forkDb
 * @param {number} markerId
 * @param {string} operation
 * @param {MarkerRow|null} baseline
 * @param {MarkerRow|null} fork
 * @param {number[]} parentIds */
function syncStateAfterUndo(forkDb, markerId, operation, baseline, fork, parentIds) {
    const sectionId = forkDb.get('SELECT library_section_id AS section_id FROM metadata_items WHERE id=?;', [parentIds[0]])?.section_id;

    // Remove this session's history for the marker so it isn't reported as purged (for adds) and so
    // edit/creation dates reflect the restored state.
    BackupManager.clearSessionActionsForMarker(markerId, sectionId, DetachedSession.actionCheckpoint());
    const purgesChanged = operation === 'add' && BackupManager.clearRestoredIdsPointingTo(markerId);
    BackupManager.refreshMarkerEditData(markerId);

    // Keep in-memory marker statistics in sync with the fork.
    if (fork) {
        MarkerCache?.removeMarkerFromCache(markerId);
    }

    if (baseline) {
        MarkerCache?.addMarkerToCache(PlexQueries.getSingleMarker(markerId));
    }

    LegacyMarkerBreakdown.Clear();
    if (purgesChanged && MarkerCache) {
        // We undid the restoration of a purged marker, so it should show up as purged again.
        BackupManager.rebuildPurges();
    }
}

/**
 * @param {ExpressResponse} response */
async function detachedStart(response) {
    assertRunningState('start detached mode');
    if (DetachedSession.active()) {
        throw new ServerError('Detached mode is already active.', 409);
    }

    const status = await DetachedSession.start({
        liveDatabase : PlexQueries.database(),
        liveDatabasePath : Config.liveDatabasePath(),
        markerTagId : PlexQueries.markerTagId(),
        snapshotActions : path => BackupManager.snapshotTo(path),
        latestActionId : () => BackupManager.latestActionId(),
    });

    MarkerEditorConfig.SetRuntimeDatabasePath(DetachedSession.runtimeDatabasePath());
    await waitForServerEvent(ServerEvents.SoftRestart, response, {
        message : 'Detached mode started.',
        detached : status,
    });
}

/**
 * @param {ExpressResponse} response */
async function detachedDiscard(response) {
    assertRunningState('discard detached mode');
    assertDetachedActive('discard detached mode');

    // Roll the backup database back to the start of the session. Just deleting new actions isn't enough,
    // since some operations modify existing rows in place (e.g. restoring purged markers).
    const snapshot = DetachedSession.actionsSnapshotPath();
    if (snapshot) {
        BackupManager.restoreFromSnapshot(snapshot);
    } else {
        Log.warn('No backup snapshot for this detached session (started by an older version), only removing new actions.');
        BackupManager.clearActionsSince(DetachedSession.actionCheckpoint());
    }

    const status = DetachedSession.finish();
    MarkerEditorConfig.SetRuntimeDatabasePath(null);
    await waitForServerEvent(ServerEvents.SoftRestart, response, {
        message : 'Detached mode discarded.',
        detached : status,
    });
}

/**
 * Update this session's backup actions to use the ids that staged markers have in the live database.
 * Must be called inside a backup database transaction.
 * @param {SqliteDatabase} forkDb
 * @param {number} checkpoint
 * @param {{[forkId: number]: number}} markerIdMap */
function remapBackupActions(forkDb, checkpoint, markerIdMap) {
    /** @type {{[forkId: number]: number}} */
    const remaps = {};
    for (const [key, liveId] of Object.entries(markerIdMap)) {
        // If we're retrying a commit that was interrupted after this step, this id was already remapped. Any actions
        // it has now are for a different marker that was remapped _to_ this id, and shouldn't be touched.
        const forkId = parseInt(key);
        const marker = toMarkerRow(forkDb.get(`SELECT ${markerColumns('f')} FROM taggings f WHERE f.id=?;`, [forkId]));
        const action = BackupManager.latestActionSince(checkpoint, forkId);
        if (action && action.parent_id === marker.parentId && action.start === marker.start && action.end === marker.end) {
            remaps[forkId] = liveId;
        }
    }

    for (const liveId of Object.values(remaps)) {
        // A marker that was both added and deleted during the session might have had this id. It never made
        // it to live, so get rid of its actions, otherwise we'll think that the live marker was deleted.
        const action = liveId in remaps ? null : BackupManager.latestActionSince(checkpoint, liveId);
        if (action?.op === MarkerOp.Delete) {
            BackupManager.clearSessionActionsForMarker(liveId, action.section_id, checkpoint);
        }
    }

    BackupManager.remapMarkerIdsSince(checkpoint, remaps);
}

/**
 * @param {ExpressResponse} response
 * @param {string} [resolution] */
async function detachedCommit(response, resolution) {
    assertRunningState('commit detached mode');
    assertDetachedActive('commit detached mode');
    resolution = validateResolution(resolution);

    const forkDb = forkDatabase();
    const tagId = PlexQueries.markerTagId();
    const checkpoint = DetachedSession.actionCheckpoint();
    const byParent = groupChangesByParent(computeMarkerChanges(forkDb, tagId));
    Log.info(`Committing detached mode changes for ${byParent.size} item(s) (conflict resolution: ${resolution}).`);

    const result = { parentCount : 0, deletedMarkers : 0, insertedMarkers : 0, updatedMarkers : 0, conflicts : 0, remappedMarkerIds : 0 };
    if (byParent.size > 0) {
        /** @type {{[oldId: number]: number}} */
        const markerIdMap = {};

        // Commit to the live database from inside of the backup database's transaction, so that if
        // either one can't be updated, we don't end up with only half of the changes.
        BackupManager.runInTransaction(() => withLiveDatabase(false /*readonly*/, liveDb => {
            // Grab the write lock up front, so we fail fast if PMS is using the database.
            liveDb.exec('BEGIN IMMEDIATE TRANSACTION;');
            try {
                for (const [parentId, parentChanges] of byParent) {
                    const plan = planParentCommit(liveDb, forkDb, tagId, parentId, parentChanges, resolution);
                    Object.assign(markerIdMap, plan.adopted);
                    if (plan.alreadyApplied) {
                        continue;
                    }

                    applyParentCommit(liveDb, tagId, plan, markerIdMap);
                    ++result.parentCount;
                    result.conflicts += plan.conflict ? 1 : 0;
                    result.deletedMarkers += plan.deletes.length;
                    result.updatedMarkers += plan.updates.length;
                    result.insertedMarkers += plan.inserts.length;
                }

                remapBackupActions(forkDb, checkpoint, markerIdMap);
                liveDb.exec('COMMIT TRANSACTION;');
            } catch (err) {
                liveDb.rollbackIfActive();
                throw err;
            }
        }));

        result.remappedMarkerIds = Object.keys(markerIdMap).length;
    }

    let status;
    try {
        status = DetachedSession.finish();
    } catch (err) {
        throw new ServerError('Changes were written to the Plex database, but detached mode could not be turned off. ' +
            `Commit again to finish, without discarding or making other changes first. ${err.message}`, 500);
    }

    MarkerEditorConfig.SetRuntimeDatabasePath(null);
    await waitForServerEvent(ServerEvents.SoftRestart, response, {
        message : 'Detached mode committed.',
        detached : status,
        commit : result,
    });
}

export function registerDetachedCommands() {
    registerCommand(PostCommands.DetachedStatus, _ => DetachedSession.status());
    registerCommand(PostCommands.DetachedStart, q => detachedStart(q.response()), true /*ownsResponse*/);
    registerCommand(PostCommands.DetachedUndoChange, q => detachedUndoChange(q.i('markerId')));
    registerCommand(PostCommands.DetachedDiscard, q => detachedDiscard(q.response()), true /*ownsResponse*/);
    registerCommand(PostCommands.DetachedCommit,
        q => detachedCommit(q.response(), q.os('resolution')), true /*ownsResponse*/);
    registerCommand(PostCommands.DetachedCommitPreview,
        q => detachedCommitPreview(q.i('includeLive') === 1, q.os('resolution')));
}
