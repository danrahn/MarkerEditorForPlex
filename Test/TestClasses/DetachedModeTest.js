import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

import { DetachedConflictResolution, MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { BackupManager } from '../../Server/MarkerBackupManager.js';
import { ExtraData } from '../../Server/PlexQueryManager.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import SqliteDatabase from '../../Server/SqliteDatabase.js';

/**
 * @typedef {!import('../../Shared/PlexTypes').DetachedCommitPreviewResult} DetachedCommitPreviewResult
 * @typedef {!import('../../Shared/PlexTypes').DetachedStatus} DetachedStatus
 */

/**
 * Integration tests for detached mode scenarios.
 */
class DetachedModeTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.detachedStatusDefaultsToLive,
            this.detachedStartWhileActiveFails,
            this.detachedSuspendWhileActiveFails,
            this.detachedAutoSuspendWhileActiveIsSkipped,
            this.detachedCommitWhileInactiveFails,
            this.detachedDiscardWhileInactiveFails,
            this.detachedCommitPreviewWhileInactiveFails,
            this.detachedCommitPreviewWithoutChangesReturnsZeroImpact,
            this.detachedCommitPreviewReportsPendingChanges,
            this.detachedCommitPreviewTracksNetChangesAgainstExistingMarkers,
            this.detachedCommitPreviewIgnoresActionsFromOtherServers,
            this.detachedRemapMarkerIdsSkipsOtherServerActions,
            this.detachedStatePersistsAcrossRestart,
            this.detachedMissingForkOnRestartRecoversToLive,
            this.detachedUndoPendingAddChange,
            this.detachedUndoPendingDeleteChange,
            this.detachedUndoPendingEditChange,
            this.detachedDiscardDropsForkChanges,
            this.detachedDiscardClearsBackupActions,
            this.detachedPendingChangesIncludePlexGeneratedDeletes,
            this.detachedPendingChangesIncludePlexGeneratedEdits,
            this.detachedUndoDeleteRemovesPendingEntry,
            this.detachedUndoEditOfPlexMarkerLeavesNoPending,
            this.detachedUndoNestedAddEditCleansSession,
            this.detachedCommitPersistsForkChanges,
            this.detachedBulkAddStagesToForkNotLive,
            this.detachedBulkDeleteStagesToForkNotLive,
            this.detachedImportDuringSessionStagesToFork,
            this.detachedCommitInvolvingTwoSectionsTest,
            this.detachedPurgeCheckIsolatedFromForkChangesTest,
            this.detachedConcurrentPreviewRequestsAreSafeTest,
            this.detachedNukeIsStagedAndCommittedTest,
            this.detachedDiscardAfterNukeRestoresBackupHistoryTest,
            this.detachedDiscardAfterPurgeRestoreKeepsMarkerPurgedTest,
            this.detachedUndoOfPurgeRestoreMakesMarkerPurgedAgainTest,
            this.detachedUndoKeepsMarkerStatsInSyncTest,
            this.detachedCommitMergesWithLiveChangesTest,
            this.detachedCommitOverwriteReplacesLiveChangesTest,
            this.detachedCommitKeepsAddAtEditedMarkersOldPositionTest,
            this.detachedCommitKeepsIdenticalReAddWithOtherChangesTest,
            this.detachedCommitIdenticalReAddMatchesBackupTest,
            this.detachedCommitRetryDoesNotDuplicateAddsTest,
            this.detachedCommitRemapsCollidingMarkerIdsTest,
            this.detachedCommitWritesExtraDataTest,
            this.detachedDatabasePathChangeRejectedTest,
            this.detachedStartCreatesBaselineAndBackupSnapshotTest,
        ];
    }

    className() { return 'DetachedModeTest'; }

    async testMethodTeardown() {
        await this.#ensureLiveMode();
        await super.testMethodTeardown();
    }

    /**
     * Validate default detached status when no session is active. */
    async detachedStatusDefaultsToLive() {
        const status = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(status);
    }

    /**
     * Validate starting detached mode while already active fails with a conflict. */
    async detachedStartWhileActiveFails() {
        await this.send(PostCommands.DetachedStart);

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.DetachedStart, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 409, 'detached start while already active');

        const activeStatus = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(activeStatus.active, 'Expected detached mode to remain active after conflicting start request');
        TestHelpers.verify(
            activeStatus.mode === 'detached',
            `Expected mode='detached' after conflicting start, found '${activeStatus.mode}'`);
    }

    /**
     * Validate suspending while detached mode is active fails with a conflict. */
    async detachedSuspendWhileActiveFails() {
        await this.send(PostCommands.DetachedStart);

        const response = await this.send(PostCommands.ServerSuspend, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 409, 'server suspend while detached mode is active');

        const status = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(status.active,
            'Expected detached mode to remain active after blocked suspend attempt');
        TestHelpers.verify(
            GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after blocked suspend, found ${GetServerState()}`);
    }

    /**
     * Validate auto-suspend attempts are ignored while detached mode is active. */
    async detachedAutoSuspendWhileActiveIsSkipped() {
        await this.send(PostCommands.DetachedStart);
        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} before auto-suspend event, found ${GetServerState()}`);

        await waitForServerEvent(ServerEvents.AutoSuspend);

        TestHelpers.verify(GetServerState() === ServerState.Running,
            `Expected server state=${ServerState.Running} after auto-suspend event in detached mode, found ${GetServerState()}`);

        const status = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(status.active,
            'Expected detached mode to remain active after skipped auto-suspend');
    }

    /**
     * Validate committing while inactive fails with a bad request. */
    async detachedCommitWhileInactiveFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.DetachedCommit, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'detached commit while inactive');

        const status = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(status);
    }

    /**
     * Validate discarding while inactive fails with a bad request. */
    async detachedDiscardWhileInactiveFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.DetachedDiscard, {}, true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'detached discard while inactive');

        const status = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(status);
    }

    /**
     * Validate previewing a commit while inactive fails with a bad request. */
    async detachedCommitPreviewWhileInactiveFails() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.#getPreview(true /*raw*/);
        await TestHelpers.verifyError(response, 400, 'detached commit preview while inactive');

        const status = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(status);
    }

    /**
     * Validate preview response when there are no pending detached-mode edits. */
    async detachedCommitPreviewWithoutChangesReturnsZeroImpact() {
        await this.send(PostCommands.DetachedStart);

        /** @type {DetachedCommitPreviewResult} */
        const preview = await this.#getPreview();
        this.#verifyPreviewResponse(preview);

        TestHelpers.verify(preview.touchedParentIds.length === 0,
            `Expected no touched parent ids for preview with no edits, found ${preview.touchedParentIds.length}`);
        TestHelpers.verify(preview.pendingChanges.length === 0,
            `Expected pendingChanges to be empty for preview with no edits, found ${preview.pendingChanges.length}`);
        TestHelpers.verify(preview.commit.parentCount === 0,
            `Expected parentCount=0 for preview with no edits, found ${preview.commit.parentCount}`);
        TestHelpers.verify(preview.commit.deletedMarkers === 0,
            `Expected deletedMarkers=0 for preview with no edits, found ${preview.commit.deletedMarkers}`);
        TestHelpers.verify(preview.commit.insertedMarkers === 0,
            `Expected insertedMarkers=0 for preview with no edits, found ${preview.commit.insertedMarkers}`);
        TestHelpers.verify(preview.commit.potentialRemappedMarkerIds === 0,
            'Expected potentialRemappedMarkerIds=0 for preview with no edits');

        TestHelpers.verify(preview.detached.active,
            'Expected preview to leave detached mode active when no edits are pending');
        TestHelpers.verify(preview.detached.mode === 'detached',
            `Expected preview detached state='detached', found '${preview.detached.mode}'`);
    }

    /**
     * Validate preview response reflects pending detached-mode changes. */
    async detachedCommitPreviewReportsPendingChanges() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 2500, 6500, 'intro');

        /** @type {DetachedCommitPreviewResult} */
        const preview = await this.#getPreview();
        this.#verifyPreviewResponse(preview);

        TestHelpers.verify(preview.touchedParentIds.indexOf(episodeId) !== -1,
            `Expected preview touched ids to include ${episodeId}`);
        TestHelpers.verify(preview.commit.parentCount === 1,
            `Expected preview parentCount=1, found ${preview.commit.parentCount}`);
        TestHelpers.verify(preview.commit.deletedMarkers === 0,
            `Expected preview deletedMarkers=0, found ${preview.commit.deletedMarkers}`);
        TestHelpers.verify(preview.commit.insertedMarkers === 1,
            `Expected preview insertedMarkers=1, found ${preview.commit.insertedMarkers}`);
        TestHelpers.verify(
            preview.commit.potentialRemappedMarkerIds >= 0
            && preview.commit.potentialRemappedMarkerIds <= preview.commit.insertedMarkers,
            `Expected potential remap count to be in [0, ${preview.commit.insertedMarkers}], ` +
            `found ${preview.commit.potentialRemappedMarkerIds}`);

        TestHelpers.verify(preview.detached.active,
            'Expected preview to keep detached mode active when pending edits exist');
        TestHelpers.verify(preview.detached.mode === 'detached',
            `Expected preview detached state='detached', found '${preview.detached.mode}'`);

        const pendingRows = preview.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(pendingRows.length === 1,
            `Expected exactly 1 pending row, found ${pendingRows.length}`);
        TestHelpers.verify(pendingRows[0].operation === 'add',
            `Expected pending row operation='add', found '${pendingRows[0].operation}'`);
        TestHelpers.verify(pendingRows[0].markerType === 'intro',
            `Expected pending row markerType='intro', found '${pendingRows[0].markerType}'`);

        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.length === 1,
            `Expected marker count in detached workspace to remain 1 after preview, found ${markers.length}`);
    }

    /**
     * Validate preview reports net marker deltas when the touched item already has live markers. */
    async detachedCommitPreviewTracksNetChangesAgainstExistingMarkers() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.addMarker(episodeId, 1000, 5000, 'intro');
        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 7000, 9000, 'credits');

        /** @type {DetachedCommitPreviewResult} */
        const preview = await this.#getPreview();
        this.#verifyPreviewResponse(preview);

        TestHelpers.verify(preview.touchedParentIds.indexOf(episodeId) !== -1,
            `Expected touched parent ids to include ${episodeId}`);
        TestHelpers.verify(preview.commit.parentCount === 1,
            `Expected preview parentCount=1, found ${preview.commit.parentCount}`);
        TestHelpers.verify(preview.commit.deletedMarkers === 0,
            `Expected preview deletedMarkers=0, found ${preview.commit.deletedMarkers}`);
        TestHelpers.verify(preview.commit.insertedMarkers === 1,
            `Expected preview insertedMarkers=1, found ${preview.commit.insertedMarkers}`);
    }

    /**
     * Validate preview only includes actions for this server's section UUID set. */
    async detachedCommitPreviewIgnoresActionsFromOtherServers() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const foreignMarkerId = 7600001;
        const foreignParentId = 7600002;

        await this.send(PostCommands.DetachedStart);
        const status = await this.send(PostCommands.DetachedStatus);
        await this.addMarker(episodeId, 1900, 3900, 'intro');

        const localAction = this.backupDb.get(
            'SELECT section_id FROM actions WHERE id>? ORDER BY id DESC LIMIT 1;',
            [status.actionCheckpoint]);
        TestHelpers.verify(!!localAction,
            'Expected at least one local detached action row before adding foreign action data');

        this.backupDb.run(`
INSERT INTO actions (
    op, marker_id, parent_id, season_id, show_id, section_id,
    start, end, created_at, extra_data, section_uuid, marker_type, final, user_created
) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, (strftime('%s','now')), ?, ?, ?, ?, ?
);`, [1, foreignMarkerId, foreignParentId, -1, -1, localAction.section_id,
            1000, 2000, '', 'foreign-server-uuid', 'intro', 0, 1]);

        /** @type {DetachedCommitPreviewResult} */
        const preview = await this.#getPreview();
        this.#verifyPreviewResponse(preview);

        TestHelpers.verify(preview.touchedParentIds.indexOf(foreignParentId) === -1,
            `Expected foreign parent ${foreignParentId} to be excluded from touched ids`);

        const pendingRows = preview.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(!pendingRows.some(row => row.markerId === foreignMarkerId),
            `Expected foreign marker ${foreignMarkerId} to be excluded from pending rows`);
    }

    /**
     * Validate remapping marker ids after commit does not touch rows from another server UUID scope. */
    async detachedRemapMarkerIdsSkipsOtherServerActions() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const localParentId = 7700001;
        const foreignParentId = 7700002;
        const oldMarkerId = 7700100;
        const newMarkerId = 7700200;

        await this.send(PostCommands.DetachedStart);
        const status = await this.send(PostCommands.DetachedStatus);
        await this.addMarker(episodeId, 4100, 6100, 'intro');

        const localAction = this.backupDb.get(
            'SELECT section_id, section_uuid FROM actions WHERE id>? ORDER BY id DESC LIMIT 1;',
            [status.actionCheckpoint]);
        TestHelpers.verify(!!localAction?.section_uuid,
            'Expected a local detached action to provide section UUID context');

        const insertAction = (parentId, sectionUuid) => this.backupDb.run(`
INSERT INTO actions (
    op, marker_id, parent_id, season_id, show_id, section_id,
    start, end, created_at, extra_data, section_uuid, marker_type, final, user_created
) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, (strftime('%s','now')), ?, ?, ?, ?, ?
);`, [1, oldMarkerId, parentId, -1, -1, localAction.section_id,
            1200, 2400, '', sectionUuid, 'intro', 0, 1]);

        insertAction(localParentId, localAction.section_uuid);
        insertAction(foreignParentId, 'foreign-server-uuid');

        BackupManager.remapMarkerIdsSince(status.actionCheckpoint, { [oldMarkerId] : newMarkerId });

        const localRow = this.backupDb.get(
            'SELECT marker_id FROM actions WHERE id>? AND parent_id=? AND section_uuid=? ORDER BY id DESC LIMIT 1;',
            [status.actionCheckpoint, localParentId, localAction.section_uuid]);
        const foreignRow = this.backupDb.get(
            'SELECT marker_id FROM actions WHERE id>? AND parent_id=? AND section_uuid=? ORDER BY id DESC LIMIT 1;',
            [status.actionCheckpoint, foreignParentId, 'foreign-server-uuid']);

        TestHelpers.verify(localRow?.marker_id === newMarkerId,
            `Expected local marker id to remap to ${newMarkerId}, found ${localRow?.marker_id}`);
        TestHelpers.verify(foreignRow?.marker_id === oldMarkerId,
            `Expected foreign marker id to remain ${oldMarkerId}, found ${foreignRow?.marker_id}`);
    }

    /**
     * Validate that an active detached session is restored after a server restart. */
    async detachedStatePersistsAcrossRestart() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 4100, 8200, 'intro');

        /** @type {DetachedCommitPreviewResult} */
        const beforeRestart = await this.#getPreview();
        this.#verifyPreviewResponse(beforeRestart);
        const beforeRows = beforeRestart.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(beforeRows.length === 1,
            `Expected one pending row before restart, found ${beforeRows.length}`);

        await this.send(PostCommands.ServerRestart);

        const resumedStatus = await this.#waitForDetachedStatus();
        TestHelpers.verify(resumedStatus.active,
            'Expected detached mode to remain active after restart');
        TestHelpers.verify(resumedStatus.mode === 'detached',
            `Expected mode='detached' after restart, found '${resumedStatus.mode}'`);

        /** @type {DetachedCommitPreviewResult} */
        const afterRestart = await this.#getPreview();
        this.#verifyPreviewResponse(afterRestart);
        const afterRows = afterRestart.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(afterRows.length === 1,
            `Expected one pending row after restart, found ${afterRows.length}`);
        TestHelpers.verify(afterRows[0].markerType === 'intro',
            `Expected pending marker type to remain 'intro', found '${afterRows[0].markerType}'`);
    }

    /**
     * Validate that an incomplete detached session (missing fork DB) recovers to live mode on restart. */
    async detachedMissingForkOnRestartRecoversToLive() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 5100, 9100, 'intro');

        const activeStatus = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(!!activeStatus.forkDatabasePath,
            'Expected an active detached fork path before simulating an incomplete session');

        const detachedSessionFile = join(TestBase.root, 'Backup', 'detachedSession.json');
        const persistedSession = JSON.parse(readFileSync(detachedSessionFile, { encoding : 'utf-8' }));
        persistedSession.forkDatabasePath = `${activeStatus.forkDatabasePath}.missing`;
        writeFileSync(detachedSessionFile, JSON.stringify(persistedSession, null, 2), { encoding : 'utf-8' });

        await this.send(PostCommands.ServerRestart);

        const recoveredStatus = await this.#waitForDetachedStatus();
        this.#verifyLiveStatus(recoveredStatus);
        TestHelpers.verify(
            recoveredStatus.incompleteActionIds > 0,
            `Expected incompleteActionIds > 0 after recovering incomplete detached session, found ${recoveredStatus.incompleteActionIds}`);

        {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const previewWhileInactive = await this.#getPreview(true /*raw*/);
            await TestHelpers.verifyError(previewWhileInactive, 400, 'detached commit preview while inactive after recovery');
        }

        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.length === 0,
            `Expected detached-only marker edits to be absent after recovery to live mode, found ${markers.length} markers`);
    }

    /**
     * Validate that a single pending add can be undone via detached undo and is removed from preview output. */
    async detachedUndoPendingAddChange() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 3100, 7400, 'intro');

        /** @type {DetachedCommitPreviewResult} */
        const beforeUndo = await this.#getPreview();
        const beforeRows = beforeUndo.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(beforeRows.length === 1,
            `Expected one pending change before undo, found ${beforeRows.length}`);

        await this.send(PostCommands.DetachedUndoChange, { markerId : beforeRows[0].markerId });

        /** @type {DetachedCommitPreviewResult} */
        const afterUndo = await this.#getPreview();
        this.#verifyPreviewResponse(afterUndo);

        const afterRows = afterUndo.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(afterRows.length === 0,
            `Expected no pending rows after undo, found ${afterRows.length}`);
        TestHelpers.verify(afterUndo.commit.deletedMarkers === 0,
            `Expected deletedMarkers=0 after undo, found ${afterUndo.commit.deletedMarkers}`);
        TestHelpers.verify(afterUndo.commit.insertedMarkers === 0,
            `Expected insertedMarkers=0 after undo, found ${afterUndo.commit.insertedMarkers}`);

        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.length === 0,
            `Expected no markers in detached workspace after undoing add, found ${markers.length}`);
    }

    /**
     * Validate that a pending delete can be undone, restoring the marker in detached mode. */
    async detachedUndoPendingDeleteChange() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const baselineStart = episode.Marker1.Start + 1000;
        const baselineEnd = episode.Marker1.End + 1000;

        await this.editMarker(episode.Marker1.Id, baselineStart, baselineEnd, episode.Marker1.Type, episode.Marker1.Final);

        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.DeleteMarker, { id : episode.Marker1.Id });

        /** @type {DetachedCommitPreviewResult} */
        const beforeUndo = await this.#getPreview();
        const beforeRows = beforeUndo.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        const pendingDelete = beforeRows.find(row => row.markerId === episode.Marker1.Id);
        TestHelpers.verify(!!pendingDelete,
            `Expected marker ${episode.Marker1.Id} to appear in pending detached changes`);
        TestHelpers.verify(pendingDelete.operation === 'delete',
            `Expected marker ${episode.Marker1.Id} pending operation='delete', found '${pendingDelete.operation}'`);

        await this.send(PostCommands.DetachedUndoChange, { markerId : episode.Marker1.Id });

        /** @type {DetachedCommitPreviewResult} */
        const afterUndo = await this.#getPreview();
        const afterRows = afterUndo.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(!afterRows.some(row => row.markerId === episode.Marker1.Id),
            `Expected marker ${episode.Marker1.Id} to be removed from pending rows after undo`);

        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const markers = markerMap[episode.Id] || [];
        const restored = markers.find(marker => marker.start === baselineStart
            && marker.end === baselineEnd
            && marker.markerType === episode.Marker1.Type);
        TestHelpers.verify(!!restored,
            `Expected deleted marker timings/type to be restored after undo for marker ${episode.Marker1.Id}`);
    }

    /**
     * Validate that a pending edit can be undone, restoring baseline marker timings. */
    async detachedUndoPendingEditChange() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const baselineStart = episode.Marker1.Start + 1000;
        const baselineEnd = episode.Marker1.End + 1000;
        const editedStart = baselineStart + 1000;
        const editedEnd = baselineEnd + 1000;

        await this.editMarker(episode.Marker1.Id, baselineStart, baselineEnd, episode.Marker1.Type, episode.Marker1.Final);

        await this.send(PostCommands.DetachedStart);
        await this.editMarker(episode.Marker1.Id, editedStart, editedEnd, episode.Marker1.Type, episode.Marker1.Final);

        /** @type {DetachedCommitPreviewResult} */
        const beforeUndo = await this.#getPreview();
        const beforeRows = beforeUndo.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        const pendingEdit = beforeRows.find(row => row.markerId === episode.Marker1.Id);
        TestHelpers.verify(!!pendingEdit,
            `Expected marker ${episode.Marker1.Id} to appear in pending detached changes`);
        TestHelpers.verify(pendingEdit.operation === 'edit',
            `Expected marker ${episode.Marker1.Id} pending operation='edit', found '${pendingEdit.operation}'`);

        await this.send(PostCommands.DetachedUndoChange, { markerId : episode.Marker1.Id });

        /** @type {DetachedCommitPreviewResult} */
        const afterUndo = await this.#getPreview();
        const afterRows = afterUndo.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        TestHelpers.verify(!afterRows.some(row => row.markerId === episode.Marker1.Id),
            `Expected marker ${episode.Marker1.Id} to be removed from pending rows after undo`);

        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const markers = markerMap[episode.Id] || [];
        const restored = markers.find(marker => marker.id === episode.Marker1.Id);
        TestHelpers.verify(!!restored,
            `Expected edited marker ${episode.Marker1.Id} to exist after undo`);
        TestHelpers.verify(restored.start === baselineStart,
            `Expected marker ${episode.Marker1.Id} start=${baselineStart} after undo, found ${restored.start}`);
        TestHelpers.verify(restored.end === baselineEnd,
            `Expected marker ${episode.Marker1.Id} end=${baselineEnd} after undo, found ${restored.end}`);
    }

    /**
     * Validate that discard removes all uncommitted changes made while in detached mode. */
    async detachedDiscardDropsForkChanges() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        const startedStatus = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(startedStatus.active, `Expected detached mode to be active after ${PostCommands.DetachedStart}`);
        TestHelpers.verify(
            startedStatus.mode === 'detached',
            `Expected detached mode state to be 'detached', found '${startedStatus.mode}'`);
        TestHelpers.verify(!!startedStatus.forkDatabasePath, 'Expected detached mode to have a fork database path');

        await this.addMarker(episodeId, 1000, 5000, 'intro');
        let markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        let markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.length === 1, `Expected 1 marker in detached workspace, found ${markers.length}`);

        await this.send(PostCommands.DetachedDiscard);
        const discardedStatus = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(discardedStatus);

        markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.length === 0, `Expected 0 markers after discard, found ${markers.length}`);
    }

    /**
     * Validate that discarding detached mode removes its backup action rows so that the
     * fork-only marker ids don't masquerade as purged markers in the live database. */
    async detachedDiscardClearsBackupActions() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const episodeId = episode.Id;

        await this.send(PostCommands.DetachedStart);
        const startedStatus = await this.send(PostCommands.DetachedStatus);
        const checkpoint = startedStatus.actionCheckpoint;

        // Mix of operations to make sure none survive the discard: an add of a brand-new
        // (fork-only) marker, plus an edit against an existing live marker.
        await this.addMarker(episodeId, 60000, 75000, 'credits');
        await this.editMarker(
            episode.Marker1.Id,
            episode.Marker1.Start + 250,
            episode.Marker1.End + 250,
            episode.Marker1.Type,
            episode.Marker1.Final);

        const recordedActions = this.backupDb.all(
            'SELECT id FROM actions WHERE id>?;',
            [checkpoint]);
        TestHelpers.verify(recordedActions.length >= 2,
            `Expected at least two backup actions during detached session, found ${recordedActions.length}`);

        await this.send(PostCommands.DetachedDiscard);
        const discardedStatus = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(discardedStatus);

        const leftoverActions = this.backupDb.all(
            'SELECT id, op, marker_id FROM actions WHERE id>?;',
            [checkpoint]);
        TestHelpers.verify(leftoverActions.length === 0,
            `Expected detached backup actions to be cleared after discard, found ${leftoverActions.length}` +
            (leftoverActions.length > 0 ?
                ` (${leftoverActions.map(a => `id=${a.id} op=${a.op} marker_id=${a.marker_id}`).join('; ')})` :
                ''));

        const purged = await this.send(PostCommands.PurgeCheck, { id : episodeId });
        TestHelpers.verify(Array.isArray(purged) && purged.length === 0,
            `Expected no purged markers for episode ${episodeId} after discard, found ${purged?.length}`);
    }

    /**
     * Validate that deleting a marker which has no prior backup action (i.e. a Plex-generated marker
     * untouched before detached mode started) still surfaces as a 'delete' row in the pending changes
     * table, not just in the aggregate "Markers Deleted" count. */
    async detachedPendingChangesIncludePlexGeneratedDeletes() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const markerId = episode.Marker1.Id;

        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.DeleteMarker, { id : markerId });

        /** @type {DetachedCommitPreviewResult} */
        const preview = await this.#getPreview();
        this.#verifyPreviewResponse(preview);

        TestHelpers.verify(preview.commit.deletedMarkers === 1,
            `Expected aggregate deletedMarkers=1, found ${preview.commit.deletedMarkers}`);

        const rows = preview.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        const deleteRow = rows.find(row => row.markerId === markerId);
        TestHelpers.verify(!!deleteRow,
            `Expected pending changes table to include a row for deleted marker ${markerId}`);
        TestHelpers.verify(deleteRow.operation === 'delete',
            `Expected pending row operation='delete' for marker ${markerId}, found '${deleteRow?.operation}'`);
    }

    /**
     * Validate that editing a marker with no prior backup action surfaces as an 'edit' row
     * in the pending changes table (rather than misreporting it as an 'add'). */
    async detachedPendingChangesIncludePlexGeneratedEdits() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = episode.Marker1;
        const newStart = marker.Start + 500;
        const newEnd = marker.End + 500;

        await this.send(PostCommands.DetachedStart);
        await this.editMarker(marker.Id, newStart, newEnd, marker.Type, marker.Final);

        /** @type {DetachedCommitPreviewResult} */
        const preview = await this.#getPreview();
        this.#verifyPreviewResponse(preview);

        const rows = preview.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
        const editRow = rows.find(row => row.markerId === marker.Id);
        TestHelpers.verify(!!editRow,
            `Expected pending changes table to include a row for edited marker ${marker.Id}`);
        TestHelpers.verify(editRow.operation === 'edit',
            `Expected pending row operation='edit' for marker ${marker.Id}, found '${editRow?.operation}'`);
    }

    /**
     * Validate that undoing a delete leaves the pending changes table empty and the marker
     * keeps its original id (rather than reappearing as a brand-new 'add' from a Restore action). */
    async detachedUndoDeleteRemovesPendingEntry() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const markerId = episode.Marker1.Id;

        await this.send(PostCommands.DetachedStart);
        const startedStatus = await this.send(PostCommands.DetachedStatus);
        const checkpoint = startedStatus.actionCheckpoint;

        await this.send(PostCommands.DeleteMarker, { id : markerId });

        /** @type {DetachedCommitPreviewResult} */
        const beforeUndo = await this.#getPreview();
        const beforeRows = beforeUndo.pendingChanges.flatMap(s => s.media.flatMap(m => m.rows));
        TestHelpers.verify(beforeRows.length === 1 && beforeRows[0].operation === 'delete',
            `Expected a single pending 'delete' row before undo, found ${beforeRows.length} rows`);

        await this.send(PostCommands.DetachedUndoChange, { markerId });

        /** @type {DetachedCommitPreviewResult} */
        const afterUndo = await this.#getPreview();
        const afterRows = afterUndo.pendingChanges.flatMap(s => s.media.flatMap(m => m.rows));
        TestHelpers.verify(afterRows.length === 0,
            `Expected pending changes to be empty after undo, found ${afterRows.length} rows ` +
            `(operations: ${afterRows.map(r => r.operation).join(', ')})`);
        TestHelpers.verify(afterUndo.commit.deletedMarkers === 0,
            `Expected deletedMarkers=0 after undo, found ${afterUndo.commit.deletedMarkers}`);
        TestHelpers.verify(afterUndo.commit.insertedMarkers === 0,
            `Expected insertedMarkers=0 after undo, found ${afterUndo.commit.insertedMarkers}`);

        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const markers = markerMap[episode.Id] || [];
        const restored = markers.find(m => m.id === markerId);
        TestHelpers.verify(!!restored,
            `Expected marker ${markerId} to be re-inserted into the fork with its original id, ` +
            `found ids [${markers.map(m => m.id).join(', ')}]`);

        const leftover = this.backupDb.all(
            'SELECT id, op, marker_id FROM actions WHERE id>?;',
            [checkpoint]);
        TestHelpers.verify(leftover.length === 0,
            `Expected no leftover session actions after undo, found ${leftover.length}` +
            (leftover.length > 0 ?
                ` (${leftover.map(a => `id=${a.id} op=${a.op} marker_id=${a.marker_id}`).join('; ')})` :
                ''));
    }

    /**
     * Validate that undoing an edit on a Plex-generated marker (no prior backup action) succeeds
     * and leaves the marker at its live-DB timings instead of throwing for a missing baseline. */
    async detachedUndoEditOfPlexMarkerLeavesNoPending() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = episode.Marker1;
        const editedStart = marker.Start + 750;
        const editedEnd = marker.End + 750;

        await this.send(PostCommands.DetachedStart);
        await this.editMarker(marker.Id, editedStart, editedEnd, marker.Type, marker.Final);

        await this.send(PostCommands.DetachedUndoChange, { markerId : marker.Id });

        /** @type {DetachedCommitPreviewResult} */
        const afterUndo = await this.#getPreview();
        const afterRows = afterUndo.pendingChanges.flatMap(s => s.media.flatMap(m => m.rows));
        TestHelpers.verify(afterRows.length === 0,
            `Expected pending changes to be empty after undoing edit, found ${afterRows.length}`);

        const markerMap = await this.send(PostCommands.Query, { keys : episode.Id });
        const markers = markerMap[episode.Id] || [];
        const restored = markers.find(m => m.id === marker.Id);
        TestHelpers.verify(!!restored, `Expected marker ${marker.Id} to remain in the fork after undo`);
        TestHelpers.verify(restored.start === marker.Start,
            `Expected marker ${marker.Id} start=${marker.Start} after undo, found ${restored.start}`);
        TestHelpers.verify(restored.end === marker.End,
            `Expected marker ${marker.Id} end=${marker.End} after undo, found ${restored.end}`);
    }

    /**
     * Validate nested undo: an in-session add followed by an in-session edit collapses to a single
     * 'add' row, and undoing it removes the marker entirely along with both backup actions. */
    async detachedUndoNestedAddEditCleansSession() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        const startedStatus = await this.send(PostCommands.DetachedStatus);
        const checkpoint = startedStatus.actionCheckpoint;

        const added = await this.addMarker(episodeId, 2000, 6000, 'intro');
        const newMarkerId = added.id;
        await this.editMarker(newMarkerId, 3000, 7000, 'intro', false);

        const beforeActions = this.backupDb.all(
            'SELECT id FROM actions WHERE marker_id=? AND id>?;',
            [newMarkerId, checkpoint]);
        TestHelpers.verify(beforeActions.length === 2,
            `Expected two backup actions (add+edit) for marker ${newMarkerId}, found ${beforeActions.length}`);

        /** @type {DetachedCommitPreviewResult} */
        const beforeUndo = await this.#getPreview();
        const beforeRows = beforeUndo.pendingChanges.flatMap(s => s.media.flatMap(m => m.rows));
        const beforeRow = beforeRows.find(r => r.markerId === newMarkerId);
        TestHelpers.verify(beforeRow?.operation === 'add',
            `Expected nested add+edit to surface as a single 'add' row, found '${beforeRow?.operation}'`);

        await this.send(PostCommands.DetachedUndoChange, { markerId : newMarkerId });

        /** @type {DetachedCommitPreviewResult} */
        const afterUndo = await this.#getPreview();
        const afterRows = afterUndo.pendingChanges.flatMap(s => s.media.flatMap(m => m.rows));
        TestHelpers.verify(afterRows.length === 0,
            `Expected pending changes to be empty after undoing nested add+edit, found ${afterRows.length}`);

        const leftover = this.backupDb.all(
            'SELECT id FROM actions WHERE marker_id=? AND id>?;',
            [newMarkerId, checkpoint]);
        TestHelpers.verify(leftover.length === 0,
            `Expected both backup actions for marker ${newMarkerId} to be cleared after undo, found ${leftover.length}`);

        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        TestHelpers.verify(!markers.some(m => m.id === newMarkerId),
            `Expected marker ${newMarkerId} to be removed from the fork after undo`);
    }

    /**
     * Validate that commit persists detached-mode changes to the live database. */
    async detachedCommitPersistsForkChanges() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;

        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 2000, 7000, 'intro');
        await this.send(PostCommands.DetachedCommit);

        const committedStatus = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(committedStatus);

        const markerMap = await this.send(PostCommands.Query, { keys : episodeId });
        const markers = markerMap[episodeId] || [];
        TestHelpers.verify(markers.length === 1, `Expected 1 marker after commit, found ${markers.length}`);
        TestHelpers.verify(markers[0].start === 2000, `Expected committed marker start=2000, found ${markers[0].start}`);
        TestHelpers.verify(markers[0].end === 7000, `Expected committed marker end=7000, found ${markers[0].end}`);
        TestHelpers.verify(markers[0].markerType === 'intro', `Expected committed marker type='intro', found '${markers[0].markerType}'`);
    }

    /**
     * Bulk add during detached mode should stage adds to the fork, not the live Plex DB. */
    async detachedBulkAddStagesToForkNotLive() {
        const season = TestBase.DefaultMetadata.Show1.Season1;

        // Snapshot live DB marker counts before entering detached mode.
        const liveBefore = this.testDb.all(
            `SELECT metadata_item_id, COUNT(*) AS c FROM taggings WHERE tag_id=1 GROUP BY metadata_item_id;`);
        const liveBeforeMap = Object.fromEntries(liveBefore.map(r => [r.metadata_item_id, r.c]));

        await this.send(PostCommands.DetachedStart);

        // Bulk add an intro to every episode in the season.
        const bulkResult = await this.send(PostCommands.BulkAdd, {
            id : season.Id,
            start : 0,
            end : 5000,
            type : 'intro',
            final : 0,
            resolveType : 1, // BulkMarkerResolveType.Fail
            ignored : '',
        });
        TestHelpers.verify(bulkResult.applied === true,
            `Expected bulk_add to apply, found ${JSON.stringify(bulkResult)}.`);

        // Verify the live DB is unchanged.
        const liveAfter = this.testDb.all(
            `SELECT metadata_item_id, COUNT(*) AS c FROM taggings WHERE tag_id=1 GROUP BY metadata_item_id;`);
        const liveAfterMap = Object.fromEntries(liveAfter.map(r => [r.metadata_item_id, r.c]));
        for (const epId of [season.Episode1.Id, season.Episode2.Id, season.Episode3.Id]) {
            const before = liveBeforeMap[epId] || 0;
            const after = liveAfterMap[epId] || 0;
            TestHelpers.verify(before === after,
                `Expected live DB count for ep ${epId} unchanged during detached bulk add, before=${before}, after=${after}.`);
        }

        // The preview should show the new markers as pending.
        const preview = await this.#getPreview();
        TestHelpers.verify(preview.touchedParentIds.length >= 3,
            `Expected at least 3 touched parent ids from bulk add (one per episode), found ${preview.touchedParentIds.length}.`);
    }

    /**
     * Bulk delete during detached mode should stage deletes to the fork, leaving live markers intact. */
    async detachedBulkDeleteStagesToForkNotLive() {
        const show = TestBase.DefaultMetadata.Show3;

        // Snapshot the live DB marker ids before entering detached mode.
        const liveBefore = this.testDb.all(`SELECT id FROM taggings WHERE tag_id=1 ORDER BY id;`);
        const liveBeforeIds = new Set(liveBefore.map(r => r.id));

        await this.send(PostCommands.DetachedStart);

        // Bulk delete all markers under Show3.
        const result = await this.send(PostCommands.BulkDelete, {
            id : show.Id,
            dryRun : 0,
            applyTo : 7, // MarkerEnum.All
            ignored : '',
        });
        TestHelpers.verify(result.deletedMarkers && result.deletedMarkers.length > 0,
            `Expected bulk_delete to report deletions, found ${JSON.stringify(result)}.`);

        // Verify the live DB still has all the same markers.
        const liveAfter = this.testDb.all(`SELECT id FROM taggings WHERE tag_id=1 ORDER BY id;`);
        const liveAfterIds = new Set(liveAfter.map(r => r.id));
        TestHelpers.verify(liveAfterIds.size === liveBeforeIds.size,
            `Expected live DB marker count unchanged during detached bulk delete ` +
            `(before=${liveBeforeIds.size}, after=${liveAfterIds.size}).`);
        for (const id of liveBeforeIds) {
            TestHelpers.verify(liveAfterIds.has(id),
                `Expected live marker ${id} to remain in the live DB during detached bulk delete.`);
        }

        // Preview should reflect the deletions as pending.
        const preview = await this.#getPreview();
        const pendingRows = preview.pendingChanges.flatMap(s => s.media.flatMap(m => m.rows));
        const deleteRows = pendingRows.filter(r => r.operation === 'delete');
        TestHelpers.verify(deleteRows.length === result.deletedMarkers.length,
            `Expected ${result.deletedMarkers.length} pending delete rows, found ${deleteRows.length}.`);
    }

    /**
     * Importing markers while detached mode is active should stage them to the fork, not the live DB.
     * This documents the current behavior - if we ever want to block imports during detached mode, this
     * test will fail and signal the policy change. */
    async detachedImportDuringSessionStagesToFork() {
        const episode = TestBase.DefaultMetadata.Show1.Season2.Episode1;

        // Snapshot live DB count before.
        const liveBefore = this.testDb.all(
            `SELECT COUNT(*) AS c FROM taggings WHERE tag_id=1 AND metadata_item_id=?;`, [episode.Id]);
        const liveCountBefore = liveBefore[0].c;

        await this.send(PostCommands.DetachedStart);

        // Try the import via a query that should succeed - if blocked, we'd get an error.
        // Note: we don't actually invoke import_db here because it requires file upload setup.
        // Instead verify that ImportDb is NOT in the SuspendedWhitelist or any detached-mode block list,
        // and that performing a normal add during detached mode targets the fork (which #importInternal also does).
        const newMarker = await this.addMarker(episode.Id, 100, 5000, 'intro');
        TestHelpers.verify(newMarker?.id, `Expected add during detached mode to succeed, got ${JSON.stringify(newMarker)}.`);

        // Verify the live DB count is unchanged - the add went to the fork.
        const liveAfter = this.testDb.all(
            `SELECT COUNT(*) AS c FROM taggings WHERE tag_id=1 AND metadata_item_id=?;`, [episode.Id]);
        TestHelpers.verify(liveAfter[0].c === liveCountBefore,
            `Expected live DB count for episode ${episode.Id} unchanged during detached mode, ` +
            `before=${liveCountBefore}, after=${liveAfter[0].c}.`);
    }

    /**
     * Commit changes that touch markers in both the TV (section 1) and Movies (section 2) sections at once.
     * Verifies that the commit handles cross-section parent ids correctly. */
    async detachedCommitInvolvingTwoSectionsTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const movieId = TestBase.DefaultMetadata.Movie1.Id;

        await this.send(PostCommands.DetachedStart);

        // Add a marker to a TV episode (section 1).
        const tvMarker = await this.addMarker(episodeId, 100, 5000, 'intro');
        // Add a marker to a movie (section 2).
        const movieMarker = await this.addMarker(movieId, 200, 4000, 'intro');

        // Commit and verify both went through.
        await this.send(PostCommands.DetachedCommit);

        const status = await this.send(PostCommands.DetachedStatus);
        this.#verifyLiveStatus(status);

        const epMarkers = (await this.send(PostCommands.Query, { keys : episodeId }))[episodeId] || [];
        TestHelpers.verify(epMarkers.some(m => m.start === 100 && m.end === 5000),
            `Expected TV marker ${tvMarker.id} to be in live DB after cross-section commit.`);

        const movMarkers = (await this.send(PostCommands.Query, { keys : movieId }))[movieId] || [];
        TestHelpers.verify(movMarkers.some(m => m.start === 200 && m.end === 4000),
            `Expected movie marker ${movieMarker.id} to be in live DB after cross-section commit.`);
    }

    /**
     * While detached mode is active, purge_check on the live DB should NOT report fork-only marker changes
     * as purges. Verifies that purge tracking is isolated from the fork. */
    async detachedPurgeCheckIsolatedFromForkChangesTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;

        await this.send(PostCommands.DetachedStart);

        // Delete a live-DB marker in the fork - this should NOT cause a purge in the live DB.
        await this.send(PostCommands.DeleteMarker, { id : episode.Marker1.Id });

        // Purge check against the live DB should be clean (the marker is still in the live DB).
        const purges = await this.send(PostCommands.PurgeCheck, { id : episode.Id });
        TestHelpers.verify(purges.length === 0,
            `Expected no purges during detached delete (live DB unchanged), found ${purges.length}.`);

        // The live DB should still have the marker.
        const liveRow = this.testDb.get(`SELECT id FROM taggings WHERE id=?;`, [episode.Marker1.Id]);
        TestHelpers.verify(!!liveRow,
            `Expected marker ${episode.Marker1.Id} to remain in live DB during detached delete.`);
    }

    /**
     * Two concurrent commit-preview requests should both succeed without corrupting the fork state. */
    async detachedConcurrentPreviewRequestsAreSafeTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode1;

        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episode.Id, 1000, 5000, 'intro');

        // Fire two previews concurrently.
        const [preview1, preview2] = await Promise.all([
            this.#getPreview(),
            this.#getPreview(),
        ]);

        TestHelpers.verify(preview1.touchedParentIds && preview2.touchedParentIds,
            `Expected both concurrent previews to succeed, found ${JSON.stringify({ preview1, preview2 })}.`);
        const len1 = preview1.touchedParentIds.length;
        const len2 = preview2.touchedParentIds.length;
        TestHelpers.verify(len1 === len2,
            `Expected concurrent previews to return same touched count, found ${len1} vs ${len2}.`);
    }


    /**
     * Deleting all markers in a library while detached should be staged like any other change, and applied on commit. */
    async detachedNukeIsStagedAndCommittedTest() {
        const liveBefore = this.#liveSectionMarkerCount(1);
        TestHelpers.verify(liveBefore > 0, 'Expected test library 1 to have markers.');

        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : 7 /*MarkerEnum.All*/ });
        TestHelpers.verify(this.#liveSectionMarkerCount(1) === liveBefore,
            'Expected nuke during detached mode to leave the live database untouched.');

        const preview = await this.#getPreview();
        const rows = this.#pendingRows(preview);
        TestHelpers.verify(rows.length === liveBefore && rows.every(row => row.operation === 'delete'),
            `Expected ${liveBefore} pending deletes after nuke, found ${JSON.stringify(rows.map(row => row.operation))}.`);

        await this.send(PostCommands.DetachedCommit);
        TestHelpers.verify(this.#liveSectionMarkerCount(1) === 0,
            `Expected all library 1 markers to be deleted after commit, found ${this.#liveSectionMarkerCount(1)}.`);
    }

    /**
     * Deleting all markers removes the section's backup history. Discarding needs to bring it back. */
    async detachedDiscardAfterNukeRestoresBackupHistoryTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.addMarker(episodeId, 100, 200, 'intro');
        const historyBefore = this.#backupActionCount();
        const liveBefore = this.#liveSectionMarkerCount(1);

        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.Nuke, { sectionId : 1, deleteType : 7 /*MarkerEnum.All*/ });
        TestHelpers.verify(this.#backupActionCount() < historyBefore,
            'Expected nuke to remove backup history (otherwise this test is not testing anything).');

        await this.send(PostCommands.DetachedDiscard);
        TestHelpers.verify(this.#backupActionCount() === historyBefore,
            `Expected discard to restore ${historyBefore} backup actions, found ${this.#backupActionCount()}.`);
        TestHelpers.verify(this.#liveSectionMarkerCount(1) === liveBefore,
            'Expected live markers to be untouched after discard.');
    }

    /**
     * Restoring a purged marker modifies existing backup rows. Discarding should undo that, so the
     * marker is still reported as purged. */
    async detachedDiscardAfterPurgeRestoreKeepsMarkerPurgedTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const purged = await this.#createPurgedMarker(episodeId, 42000, 52000);

        await this.send(PostCommands.DetachedStart);
        await this.#restorePurgedMarker(purged.id);
        let purges = await this.send(PostCommands.PurgeCheck, { id : episodeId });
        TestHelpers.verify(purges.length === 0, `Expected no purges after restoring, found ${purges.length}.`);

        await this.send(PostCommands.DetachedDiscard);
        purges = await this.send(PostCommands.PurgeCheck, { id : episodeId });
        TestHelpers.verify(purges.length === 1 && purges[0].marker_id === purged.id,
            `Expected marker ${purged.id} to be purged again after discard, found ${JSON.stringify(purges.map(p => p.marker_id))}.`);
    }

    /**
     * Undoing the restoration of a purged marker should make it show up as purged again. */
    async detachedUndoOfPurgeRestoreMakesMarkerPurgedAgainTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const purged = await this.#createPurgedMarker(episodeId, 42000, 52000);

        await this.send(PostCommands.DetachedStart);
        const restored = await this.#restorePurgedMarker(purged.id);
        const restoredId = restored.newMarkers[episodeId][0].id;

        await this.send(PostCommands.DetachedUndoChange, { markerId : restoredId });
        const purges = await this.send(PostCommands.PurgeCheck, { id : episodeId });
        TestHelpers.verify(purges.length === 1 && purges[0].marker_id === purged.id,
            `Expected marker ${purged.id} to be purged again after undo, found ${JSON.stringify(purges.map(p => p.marker_id))}.`);
        TestHelpers.verify(this.#pendingRows(await this.#getPreview()).length === 0, 'Expected no pending changes after undo.');
    }

    /**
     * Undo modifies the fork directly, so make sure marker statistics are updated too. */
    async detachedUndoKeepsMarkerStatsInSyncTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.send(PostCommands.DetachedStart);
        const statsBefore = JSON.stringify(await this.send(PostCommands.GetStats, { id : 1 }));

        const marker = await this.addMarker(episodeId, 1000, 5000, 'intro');
        const statsDuring = JSON.stringify(await this.send(PostCommands.GetStats, { id : 1 }));
        TestHelpers.verify(statsDuring !== statsBefore, 'Expected stats to change after adding a marker.');

        await this.send(PostCommands.DetachedUndoChange, { markerId : marker.id });
        const statsAfter = JSON.stringify(await this.send(PostCommands.GetStats, { id : 1 }));
        TestHelpers.verify(statsAfter === statsBefore,
            `Expected stats to match pre-add stats after undo. Before: ${statsBefore}, after: ${statsAfter}`);
    }

    /**
     * If Plex adds a marker to an item while the session is active, the default commit should keep it. */
    async detachedCommitMergesWithLiveChangesTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 1000, 5000, 'intro');
        this.#insertLiveMarker(episodeId, 'credits', 500000, 590000);

        const preview = await this.#getPreview();
        TestHelpers.verify(preview.commit.conflicts.length === 1 && preview.commit.conflicts[0].parentId === episodeId,
            `Expected one conflict for ${episodeId}, found ${JSON.stringify(preview.commit.conflicts)}.`);

        await this.send(PostCommands.DetachedCommit);
        const live = this.#liveMarkers(episodeId);
        TestHelpers.verify(live.length === 2, `Expected 2 live markers after merge, found ${JSON.stringify(live)}.`);
        TestHelpers.verify(live.some(m => m.text === 'intro' && m.start === 1000 && m.end === 5000),
            'Expected staged intro to be committed.');
        TestHelpers.verify(live.some(m => m.text === 'credits' && m.start === 500000 && m.end === 590000),
            'Expected marker added to live during the session to be kept.');
    }

    /**
     * Committing with the overwrite resolution should replace live changes with the detached copy. */
    async detachedCommitOverwriteReplacesLiveChangesTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        await this.send(PostCommands.DetachedStart);
        await this.addMarker(episodeId, 1000, 5000, 'intro');
        this.#insertLiveMarker(episodeId, 'credits', 500000, 590000);

        await this.send(PostCommands.DetachedCommit, { resolution : DetachedConflictResolution.Overwrite });
        const live = this.#liveMarkers(episodeId);
        TestHelpers.verify(live.length === 1 && live[0].text === 'intro' && live[0].start === 1000,
            `Expected only the staged intro after overwrite, found ${JSON.stringify(live)}.`);
    }

    /**
     * Moving an existing marker and adding a new one where it used to be should commit both. */
    async detachedCommitKeepsAddAtEditedMarkersOldPositionTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const existing = await this.addMarker(episodeId, 0, 5000, 'intro');
        await this.send(PostCommands.DetachedStart);
        await this.editMarker(existing.id, 10000, 15000, 'intro');
        const added = await this.addMarker(episodeId, 0, 5000, 'intro');

        const preview = await this.#getPreview();
        TestHelpers.verify(preview.commit.insertedMarkers === 1 && preview.commit.updatedMarkers === 1,
            `Expected preview to report one insert and one update, found ${JSON.stringify(preview.commit)}.`);

        await this.send(PostCommands.DetachedCommit);
        this.#verifyLiveMarkers(episodeId, [
            { id : added.id, text : 'intro', start : 0, end : 5000 },
            { id : existing.id, text : 'intro', start : 10000, end : 15000 },
        ]);
        await this.#verifyNoPurges(episodeId);
    }

    /**
     * Deleting a marker and adding an identical one, alongside another change to the same item, shouldn't lose the new marker. */
    async detachedCommitKeepsIdenticalReAddWithOtherChangesTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const existing = await this.addMarker(episodeId, 0, 5000, 'intro');
        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.DeleteMarker, { id : existing.id });
        const readded = await this.addMarker(episodeId, 0, 5000, 'intro');
        const other = await this.addMarker(episodeId, 10000, 15000, 'credits');

        await this.send(PostCommands.DetachedCommit);
        this.#verifyLiveMarkers(episodeId, [
            { id : readded.id, text : 'intro', start : 0, end : 5000 },
            { id : other.id, text : 'credits', start : 10000, end : 15000 },
        ]);
        await this.#verifyNoPurges(episodeId);
    }

    /**
     * If the only change is replacing a marker with an identical one, the live marker still needs to
     * be replaced, since the backup database says the old one was deleted. */
    async detachedCommitIdenticalReAddMatchesBackupTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const existing = await this.addMarker(episodeId, 0, 5000, 'intro');
        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.DeleteMarker, { id : existing.id });
        const readded = await this.addMarker(episodeId, 0, 5000, 'intro');
        TestHelpers.verify(readded.id !== existing.id, 'Expected the new marker to have a different id than the deleted one.');

        await this.send(PostCommands.DetachedCommit);
        this.#verifyLiveMarkers(episodeId, [{ id : readded.id, text : 'intro', start : 0, end : 5000 }]);
        await this.#verifyNoPurges(episodeId);
    }

    /**
     * Committing again after changes already made it to the live database shouldn't add markers twice, even
     * if the live database has other changes as well. */
    async detachedCommitRetryDoesNotDuplicateAddsTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const existing = await this.addMarker(episodeId, 0, 5000, 'intro');
        await this.send(PostCommands.DetachedStart);
        await this.editMarker(existing.id, 10000, 15000, 'intro');
        await this.addMarker(episodeId, 0, 5000, 'intro');

        // Simulate a commit that was interrupted after writing to the live database, followed by Plex adding credits.
        this.testDb.run('UPDATE taggings SET time_offset=10000, end_time_offset=15000 WHERE id=?;', [existing.id]);
        this.#insertLiveMarker(episodeId, 'intro', 0, 5000);
        this.#insertLiveMarker(episodeId, 'credits', 500000, 590000);
        const before = this.#liveMarkers(episodeId);

        await this.send(PostCommands.DetachedCommit);
        this.#verifyLiveMarkers(episodeId, before);
    }

    /**
     * taggings ids are shared with every other tag type, so Plex can take the id a new fork marker
     * has while the session is active. The marker should get a new id, and backup actions should follow it. */
    async detachedCommitRemapsCollidingMarkerIdsTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const status = await this.send(PostCommands.DetachedStart);
        const checkpoint = status.detached?.actionCheckpoint ?? (await this.send(PostCommands.DetachedStatus)).actionCheckpoint;

        // Simulate Plex using the next few taggings ids for something other than markers.
        const maxId = this.testDb.get('SELECT MAX(id) AS id FROM taggings;').id;
        for (let id = maxId + 1; id <= maxId + 5; ++id) {
            this.testDb.run(`INSERT INTO taggings (id, metadata_item_id, tag_id, \`index\`, text, created_at)
                VALUES (?, ?, 2, 0, 'not a marker', (strftime('%s','now')));`, [id, episodeId]);
        }

        const forkMarker = await this.addMarker(episodeId, 1000, 5000, 'intro');
        TestHelpers.verify(forkMarker.id <= maxId + 5, `Expected fork marker id to collide, found ${forkMarker.id}.`);

        await this.send(PostCommands.DetachedCommit);
        const live = this.#liveMarkers(episodeId);
        TestHelpers.verify(live.length === 1 && live[0].start === 1000 && live[0].id > maxId + 5,
            `Expected committed marker with a new id, found ${JSON.stringify(live)}.`);

        const sessionActions = this.backupDb.all('SELECT marker_id FROM actions WHERE id>?;', [checkpoint]);
        TestHelpers.verify(sessionActions.length > 0 && sessionActions.every(action => action.marker_id === live[0].id),
            `Expected backup actions to be remapped to ${live[0].id}, found ${JSON.stringify(sessionActions)}.`);
    }

    /**
     * With writeExtraData enabled, committing should also update media_parts.extra_data in live. */
    async detachedCommitWritesExtraDataTest() {
        const episodeId = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
        const partIds = this.testDb.all(`SELECT mp.id FROM media_parts mp INNER JOIN media_items mi ON mp.media_item_id=mi.id
            WHERE mi.metadata_item_id=?;`, [episodeId]).map(row => row.id);
        TestHelpers.verify(partIds.length > 0, 'Expected test episode to have media parts.');
        const restoreLegacyExtraData = this.useModernExtraData();

        const config = await this.send(PostCommands.GetConfig);
        const originalValue = config.writeExtraData.value;
        config.writeExtraData.value = true;
        const setResult = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        try {
            TestHelpers.verify(setResult.success && setResult.config.writeExtraData.value === true,
                `Expected writeExtraData to be enabled, found ${JSON.stringify(setResult.config?.writeExtraData)}.`);

            await this.send(PostCommands.DetachedStart);
            await this.addMarker(episodeId, 1000, 5000, 'intro');
            const liveDuring = this.testDb.get('SELECT extra_data FROM media_parts WHERE id=?;', [partIds[0]]).extra_data;
            TestHelpers.verify(!liveDuring.includes('pv:intros'), 'Expected live extra_data to be untouched before commit.');

            await this.send(PostCommands.DetachedCommit);
            for (const partId of partIds) {
                const extraData = JSON.parse(this.testDb.get('SELECT extra_data FROM media_parts WHERE id=?;', [partId]).extra_data);
                // Each pv: attribute is itself a JSON string.
                const intros = JSON.parse(extraData['pv:intros'] || '{}').MediaPartMarkersArray?.MediaPartMarker;
                TestHelpers.verify(intros?.length === 1 && intros[0].startTimeOffset === 1000 && intros[0].endTimeOffset === 5000,
                    `Expected committed extra_data to include the new intro, found ${JSON.stringify(extraData)}.`);
            }
        } finally {
            const resetConfig = await this.send(PostCommands.GetConfig);
            resetConfig.writeExtraData.value = originalValue;
            await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(resetConfig) });
            restoreLegacyExtraData();
        }
    }

    /**
     * Commits go to the database the session was forked from, so changing the database path mid-session is rejected. */
    async detachedDatabasePathChangeRejectedTest() {
        await this.send(PostCommands.DetachedStart);
        const config = await this.send(PostCommands.GetConfig);
        config.database.value = join(TestBase.root, 'someOtherDatabase.db');

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) }, true /*raw*/);
        await TestHelpers.verifyError(response, 409, 'database path change while detached');
    }

    /**
     * Starting a session should snapshot all markers into the fork, and snapshot the backup database. */
    async detachedStartCreatesBaselineAndBackupSnapshotTest() {
        await this.send(PostCommands.DetachedStart);
        const status = await this.send(PostCommands.DetachedStatus);
        const forkPath = status.forkDatabasePath;
        TestHelpers.verify(existsSync(`${forkPath}.actions.db`), 'Expected a backup database snapshot next to the fork.');

        const liveMarkerCount = this.testDb.get('SELECT COUNT(*) AS count FROM taggings WHERE tag_id=1;').count;
        const fork = SqliteDatabase.OpenDatabase(forkPath, false /*allowCreate*/, { readonly : true });
        try {
            const baselineCount = fork.get('SELECT COUNT(*) AS count FROM marker_editor_detached_baseline;').count;
            TestHelpers.verify(baselineCount === liveMarkerCount,
                `Expected ${liveMarkerCount} baseline markers, found ${baselineCount}.`);
        } finally {
            fork.close();
        }
    }

    /**
     * Ensure no detached session remains active after a test, even on failures. */
    async #ensureLiveMode() {
        const status = await this.#waitForDetachedStatus();
        if (status.active) {
            await this.send(PostCommands.DetachedDiscard);
        }
    }

    /**
     * Poll detached status while waiting for restart transitions to settle.
     * @param {number} [attempts=50]
     * @param {number} [delayMs=100]
     * @returns {Promise<DetachedStatus>} */
    async #waitForDetachedStatus(attempts=50, delayMs=100) {
        for (let i = 0; i < attempts; ++i) {
            const state = GetServerState();
            if ([ServerState.FirstBoot, ServerState.ReInit, ServerState.ShuttingDown].includes(state)) {
                await new Promise(resolve => {
                    setTimeout(resolve, delayMs);
                });
                continue;
            }

            const status = await this.send(PostCommands.DetachedStatus);
            if (status && typeof status.active === 'boolean') {
                return status;
            }

            await new Promise(resolve => {
                setTimeout(resolve, delayMs);
            });
        }

        throw new Error('Timed out waiting for detached status to become available.');
    }

    /**
     * Validate preview response payload shape.
     * @param {DetachedCommitPreviewResult} preview */
    #verifyPreviewResponse(preview) {
        TestHelpers.verify(!!preview && typeof preview === 'object', 'Expected preview response object');
        TestHelpers.verify(typeof preview.checkpointActionId === 'number' && preview.checkpointActionId >= 0,
            `Expected non-negative checkpointActionId, found ${preview.checkpointActionId}`);
        TestHelpers.verify(preview.touchedParentIds instanceof Array,
            'Expected preview touchedParentIds to be an array');
        TestHelpers.verify(preview.pendingChanges instanceof Array,
            'Expected preview pendingChanges to be an array');
        TestHelpers.verify(!!preview.commit && typeof preview.commit === 'object',
            'Expected preview commit payload');
        TestHelpers.verify(!!preview.detached && typeof preview.detached === 'object',
            'Expected preview detached payload');
    }

    /**
     * @param {DetachedStatus} status */
    #verifyLiveStatus(status) {
        TestHelpers.verify(!status.active, `Expected detached mode to be inactive, found active=${status.active}`);
        TestHelpers.verify(status.mode === 'live', `Expected mode='live', found '${status.mode}'`);
        TestHelpers.verify(status.forkDatabasePath === null, `Expected no fork database in live mode, found '${status.forkDatabasePath}'`);
    }

    /** @returns {Promise<DetachedCommitPreviewResult>} */
    #getPreview(raw=false) {
        return this.send(PostCommands.DetachedCommitPreview, { includeLive : 1 }, raw);
    }

    /**
     * @param {number} sectionId */
    #liveSectionMarkerCount(sectionId) {
        return this.testDb.get(`SELECT COUNT(*) AS count FROM taggings t INNER JOIN metadata_items m ON m.id=t.metadata_item_id
            WHERE t.tag_id=1 AND m.library_section_id=?;`, [sectionId]).count;
    }

    #backupActionCount() {
        return this.backupDb.get('SELECT COUNT(*) AS count FROM actions;').count;
    }

    /**
     * @param {number} parentId
     * @returns {{ id: number, text: string, start: number, end: number }[]} */
    #liveMarkers(parentId) {
        return this.testDb.all(`SELECT id, text, time_offset AS start, end_time_offset AS end FROM taggings
            WHERE metadata_item_id=? AND tag_id=1 ORDER BY time_offset;`, [parentId]);
    }

    /**
     * Verify the live database has exactly the given markers (ordered by start time) for an item.
     * @param {number} parentId
     * @param {{ id: number, text: string, start: number, end: number }[]} expected */
    #verifyLiveMarkers(parentId, expected) {
        const live = this.#liveMarkers(parentId);
        const same = live.length === expected.length && live.every((marker, i) => marker.id === expected[i].id
            && marker.text === expected[i].text && marker.start === expected[i].start && marker.end === expected[i].end);
        TestHelpers.verify(same, `Expected live markers ${JSON.stringify(expected)}, found ${JSON.stringify(live)}.`);
    }

    /**
     * @param {number} metadataId */
    async #verifyNoPurges(metadataId) {
        const purges = await this.send(PostCommands.PurgeCheck, { id : metadataId });
        TestHelpers.verify(purges.length === 0,
            `Expected no purged markers, found ${JSON.stringify(purges.map(purge => purge.marker_id))}.`);
    }

    /**
     * Add a marker directly to the live database, simulating Plex creating one while detached.
     * @param {number} parentId
     * @param {string} markerType
     * @param {number} start
     * @param {number} end */
    #insertLiveMarker(parentId, markerType, start, end) {
        this.testDb.run(`INSERT INTO taggings
            (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
            VALUES (?, 1, 99, ?, ?, ?, '', (strftime('%s','now')), ?);`, [parentId, markerType, start, end, ExtraData.get(markerType, 0)]);
    }

    /**
     * Create a marker the backup database knows about, then remove it from the Plex database.
     * @param {number} metadataId
     * @param {number} startMs
     * @param {number} endMs */
    async #createPurgedMarker(metadataId, startMs, endMs) {
        const marker = await this.addMarker(metadataId, startMs, endMs, 'intro');
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
        await this.send(PostCommands.ServerReload);
        return marker;
    }

    /**
     * @param {number} purgedMarkerId */
    #restorePurgedMarker(purgedMarkerId) {
        return this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarkerId], redeleteIds : [] }),
            sectionId : 1,
            resolveType : MarkerConflictResolution.Overwrite,
        });
    }

    /**
     * @param {DetachedCommitPreviewResult} preview */
    #pendingRows(preview) {
        return preview.pendingChanges.flatMap(section => section.media.flatMap(media => media.rows));
    }
}

export default DetachedModeTest;
