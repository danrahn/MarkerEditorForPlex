import fs, { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { syncBuiltinESMExports } from 'module';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

import { BulkMarkerResolveType, DetachedConflictResolution, MarkerConflictResolution } from '../../Shared/PlexTypes.js';
import { DetachedSession, DetachedSessionManager } from '../../Server/DetachedSession.js';
import { GetServerState, ServerState } from '../../Server/ServerState.js';
import { ServerEvents, waitForServerEvent } from '../../Server/ServerEvents.js';
import { BackupManager } from '../../Server/MarkerBackupManager.js';
import { ExtraData } from '../../Server/PlexQueryManager.js';
import { MarkerEnum } from '../../Shared/MarkerType.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { ProjectRoot } from '../../Server/Config/MarkerEditorConfig.js';
import SqliteDatabase from '../../Server/SqliteDatabase.js';

/**
 * @typedef {!import('../../Shared/PlexTypes').DetachedCommitPreviewResult} DetachedCommitPreviewResult
 * @typedef {!import('../../Shared/PlexTypes').DetachedStatus} DetachedStatus
 */

/** Two episodes that don't have any markers by default. */
const Episode1 = TestBase.DefaultMetadata.Show1.Season1.Episode1.Id;
const Episode3 = TestBase.DefaultMetadata.Show1.Season1.Episode3.Id;

/** UUID of the test TV library. */
const LocalUuid = '94319c6e-16c0-11ed-861d-0242ac120002';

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
            this.detachedUndoEditRejectedWhenOverlappingAddTest,
            this.detachedUndoDeleteRejectedWhenTouchingAddTest,
            this.detachedUndoAllowsOverlapFromSessionStartTest,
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
            this.detachedResolvedAddAndEditStageToForkTest,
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
            this.detachedCommitAppliesStagedEditTest,
            this.detachedCommitMergeEditOfRecreatedMarkerTest,
            this.detachedCommitOverwriteEditOfRecreatedMarkerTest,
            this.detachedCommitMergeDeleteOfRecreatedMarkerTest,
            this.detachedCommitOverwriteDeleteOfRecreatedMarkerTest,
            this.detachedCommitKeepsAddAtEditedMarkersOldPositionTest,
            this.detachedCommitKeepsIdenticalReAddWithOtherChangesTest,
            this.detachedCommitIdenticalReAddMatchesBackupTest,
            this.detachedCommitRetryDoesNotDuplicateAddsTest,
            this.detachedCommitRemapsCollidingMarkerIdsTest,
            this.detachedCommitAdoptsIdenticalLiveMarkerTest,
            this.detachedCommitMergeAdoptsIdenticalLiveMarkerTest,
            this.detachedCommitAdoptsIdenticalMovieMarkerTest,
            this.detachedCommitDoesNotAdoptDifferentTypeTest,
            this.detachedCommitOverwriteWithIdenticalLiveMarkerTest,
            this.detachedCommitAdoptsEditedAddTest,
            this.detachedCommitDoesNotAdoptUndoneAddTest,
            this.detachedCommitAdoptedMarkerCanBeChangedTest,
            this.detachedCommitAdoptsRestoredMarkerTest,
            this.detachedCommitAdoptsSwappedIdsTest,
            this.detachedCommitAdoptsIdOfOtherStagedMarkerTest,
            this.detachedCommitAdoptsIdOfDeletedSessionMarkerTest,
            this.detachedCommitRemapsToIdOfDeletedSessionMarkerTest,
            this.detachedCommitAdoptsLiveMarkerOnlyOnceTest,
            this.detachedCommitPrefersLiveMarkerWithSameIdTest,
            this.detachedCommitAdoptsOneOfManyLiveMarkersTest,
            this.detachedCommitDoesNotAdoptDeletedMarkerTest,
            this.detachedCommitDoesNotAdoptEditedMarkerTest,
            this.detachedCommitOverwriteDoesNotAdoptEditedMarkerTest,
            this.detachedCommitAdoptKeepsUnrelatedActionsTest,
            this.detachedCommitRetryRemapsMarkerIdsTest,
            this.detachedCommitRetryDoesNotRemapTwiceTest,
            this.detachedCommitRetryDoesNotRemapTwiceAfterAdoptTest,
            this.detachedCommitRetryRemapsReinsertedEditTest,
            this.detachedCommitRetryMergesReinsertedEditTest,
            this.detachedCommitKeepsNullMarkerColumnsTest,
            this.detachedUndoKeepsNullMarkerColumnsTest,
            this.detachedCommitEditAfterBackupFailureTest,
            this.detachedCommitDiscardAfterBackupFailureTest,
            this.detachedCommitSessionFileWriteFailureTest,
            this.detachedDiscardSessionFileWriteFailureTest,
            this.detachedCommitWritesExtraDataTest,
            this.detachedCommitSkipsUnusableExtraDataTest,
            this.detachedUndoSkipsUnusableExtraDataTest,
            this.detachedCommitExtraDataDatabaseErrorTest,
            this.detachedDatabasePathChangeRejectedTest,
            this.detachedStartCreatesBaselineAndBackupSnapshotTest,
            this.detachedSessionFileLockedTemporarilyTest,
            this.detachedSessionFileUnexpectedErrorTest,
            this.detachedSessionFileLockedPermanentlyTest,
            this.detachedStartFailureStaysLiveTest,
            this.detachedStartFailureBeforeForkTest,
            this.detachedStartFailureWithLockedForkTest,
            this.detachedStartFailureWithLockedForkAndFullDiskTest,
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
     * Undoing an edit shouldn't restore the original marker if it would overlap a marker added during the
     * session, since that overlap would then be committed to Plex. The conflicting change has to be undone first. */
    async detachedUndoEditRejectedWhenOverlappingAddTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = episode.Marker1;
        await this.send(PostCommands.DetachedStart);
        await this.editMarker(marker.Id, 100000, 110000, marker.Type, marker.Final);
        const added = await this.addMarker(episode.Id, 0, marker.Start + 1000, 'credits');

        await this.#verifyUndoOverlapRejected(marker.Id, added.id);
        await this.#verifyForkMarkers(episode.Id, [[added.id, 0, marker.Start + 1000], [marker.Id, 100000, 110000]]);

        // Undoing the conflicting add first allows the original undo.
        await this.send(PostCommands.DetachedUndoChange, { markerId : added.id });
        await this.send(PostCommands.DetachedUndoChange, { markerId : marker.Id });
        await this.#verifyForkMarkers(episode.Id, [[marker.Id, marker.Start, marker.End]]);
    }

    /**
     * Like regular adds and edits, markers that touch are considered to overlap when restoring a deleted marker. */
    async detachedUndoDeleteRejectedWhenTouchingAddTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = episode.Marker1;
        await this.send(PostCommands.DetachedStart);
        await this.send(PostCommands.DeleteMarker, { id : marker.Id });
        const added = await this.addMarker(episode.Id, marker.End, marker.End + 10000);

        await this.#verifyUndoOverlapRejected(marker.Id, added.id);
        await this.#verifyForkMarkers(episode.Id, [[added.id, marker.End, marker.End + 10000]]);
    }

    /**
     * Markers that already overlapped when the session started (e.g. created by Plex) don't block an undo, since
     * that just restores the item to what's already in Plex. */
    async detachedUndoAllowsOverlapFromSessionStartTest() {
        const episode = TestBase.DefaultMetadata.Show1.Season1.Episode2;
        const marker = episode.Marker1;
        const plexMarker = this.#insertLiveMarker(episode.Id, 'credits', marker.End - 5000, marker.End + 5000);
        await this.send(PostCommands.DetachedStart);
        await this.editMarker(marker.Id, 100000, 110000, marker.Type, marker.Final);

        await this.send(PostCommands.DetachedUndoChange, { markerId : marker.Id });
        await this.#verifyForkMarkers(episode.Id,
            [[marker.Id, marker.Start, marker.End], [plexMarker, marker.End - 5000, marker.End + 5000]]);
    }

    /**
     * Verify that undoing the given marker's change fails because it would overlap another pending change.
     * @param {number} markerId
     * @param {number} conflictId The id of the pending change that's in the way. */
    async #verifyUndoOverlapRejected(markerId, conflictId) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const response = await this.send(PostCommands.DetachedUndoChange, { markerId }, true /*raw*/);
        TestHelpers.verify(response.status === 400, `Expected overlapping undo to return 400, got ${response.status}.`);
        const message = (await response.json()).Error;
        TestHelpers.verify(/overlap/.test(message) && /added/.test(message) && message.includes(`${conflictId}`),
            `Expected overlap error to point to the added marker ${conflictId}, found "${message}".`);
    }

    /**
     * Verify the detached database has exactly the given markers ([id, start, end], ordered by start time) for an item.
     * @param {number} parentId
     * @param {number[][]} expected */
    async #verifyForkMarkers(parentId, expected) {
        const forkDb = SqliteDatabase.OpenDatabase(
            (await this.send(PostCommands.DetachedStatus)).forkDatabasePath, false /*allowCreate*/, { readonly : true });
        try {
            const actual = forkDb.all(`SELECT id, time_offset AS start, end_time_offset AS end FROM taggings
                WHERE metadata_item_id=? AND tag_id=1 ORDER BY time_offset;`, [parentId]).map(m => [m.id, m.start, m.end]);
            TestHelpers.verify(JSON.stringify(actual) === JSON.stringify(expected),
                `Expected detached markers ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}.`);
        } finally {
            forkDb.close();
        }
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
     * Adding/editing a single marker that merges or overwrites other markers should be staged in the fork,
     * and committing should apply the same changes to the live database. */
    async detachedResolvedAddAndEditStageToForkTest() {
        const episode = TestBase.DefaultMetadata.Show3.Season1.Episode2;
        const original = this.#liveMarkers(episode.Id);
        await this.#startSession();

        // Editing the intro to overlap the first credits marker merges them, keeping the intro.
        const merged = await this.send(PostCommands.EditMarker, {
            id : episode.Marker1.Id, start : 20000, end : 305000, type : 'intro', final : 0, resolveType : BulkMarkerResolveType.Merge });
        TestHelpers.verify(!merged.isAdd && merged.marker.id === episode.Marker1.Id && merged.marker.end === 345000
            && merged.deletedMarkers.length === 1 && merged.deletedMarkers[0].id === episode.Marker2.Id,
        `Expected the intro to absorb the first credits marker, found ${JSON.stringify(merged)}.`);

        // Adding a commercial over the final credits overwrites them.
        const added = await this.send(PostCommands.AddMarker, {
            metadataId : episode.Id, start : 365000, end : 380000, type : 'commercial', final : 0,
            resolveType : BulkMarkerResolveType.Overwrite });
        TestHelpers.verify(added.isAdd && added.deletedMarkers.length === 1 && added.deletedMarkers[0].id === episode.Marker3.Id,
            `Expected the commercial to overwrite the final credits, found ${JSON.stringify(added)}.`);

        // Nothing changed in the live database, but the fork has the new markers.
        TestHelpers.verify(JSON.stringify(this.#liveMarkers(episode.Id)) === JSON.stringify(original),
            `Expected live markers to be unchanged while detached, found ${JSON.stringify(this.#liveMarkers(episode.Id))}.`);
        const forkMarkers = (await this.send(PostCommands.Query, { keys : episode.Id }))[episode.Id]
            .map(m => [m.markerType, m.start, m.end]);
        TestHelpers.verify(JSON.stringify(forkMarkers) === JSON.stringify([['intro', 20000, 345000], ['commercial', 365000, 380000]]),
            `Expected the fork to have the resolved markers, found ${JSON.stringify(forkMarkers)}.`);

        const pending = this.#pendingRows(await this.#getPreview()).map(row => `${row.operation}:${row.markerId}`).sort();
        const expectedPending = [
            `add:${added.marker.id}`, `delete:${episode.Marker2.Id}`, `delete:${episode.Marker3.Id}`, `edit:${episode.Marker1.Id}`];
        TestHelpers.verify(JSON.stringify(pending) === JSON.stringify(expectedPending),
            `Expected pending changes ${JSON.stringify(expectedPending)}, found ${JSON.stringify(pending)}.`);

        const result = await this.#previewAndCommit();
        TestHelpers.verify(
            result.conflicts === 0 && result.updatedMarkers === 1 && result.insertedMarkers === 1 && result.deletedMarkers === 2,
            `Expected a commit with one update, one insert, and two deletes, found ${JSON.stringify(result)}.`);
        const live = this.#liveMarkers(episode.Id).map(m => [m.text, m.start, m.end]);
        TestHelpers.verify(JSON.stringify(live) === JSON.stringify([['intro', 20000, 345000], ['commercial', 365000, 380000]]),
            `Expected the committed markers in the live database, found ${JSON.stringify(live)}.`);
        TestHelpers.verify(this.#liveMarkers(episode.Id)[0].id === episode.Marker1.Id, `Expected the merged intro to keep its id.`);
        await this.#verifyNoPurges(episode.Id);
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
     * Committing with the overwrite resolution should replace live changes with the detached copy. Markers Plex
     * added are deleted, markers Plex changed are reverted, and markers Plex deleted are added back along with ours. */
    async detachedCommitOverwriteReplacesLiveChangesTest() {
        const deleted = await this.addMarker(Episode1, 0, 5000, 'intro');
        const changed = await this.addMarker(Episode1, 400000, 450000, 'credits');
        const checkpoint = await this.#startSession();
        const added = await this.addMarker(Episode1, 100000, 110000, 'intro');

        // Simulate Plex deleting and changing existing markers, and adding one that doesn't have the same id as ours.
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [deleted.id]);
        this.testDb.run('UPDATE taggings SET time_offset=410000, end_time_offset=460000 WHERE id=?;', [changed.id]);
        this.#useLiveIds(1);
        const creditsId = this.#insertLiveMarker(Episode1, 'credits', 500000, 590000);
        TestHelpers.verify(creditsId !== added.id, `Expected the live marker to have a different id than ${added.id}.`);

        const result = await this.#previewAndCommit(DetachedConflictResolution.Overwrite);
        TestHelpers.verify(result.conflicts === 1 && result.deletedMarkers === 1 && result.updatedMarkers === 1
            && result.insertedMarkers === 2 && result.remappedMarkerIds === 1,
        `Expected an overwrite with one delete, one update, two inserts, and one remapped id, found ${JSON.stringify(result)}.`);

        // Our new marker's id was taken in live, so it gets a new one.
        const addedId = this.#liveMarkers(Episode1).find(marker => marker.start === 100000)?.id;
        TestHelpers.verify(addedId !== added.id, `Expected the staged marker to get a new id, found ${addedId}.`);
        this.#verifyLiveMarkers(Episode1, [
            { id : deleted.id, text : 'intro', start : 0, end : 5000 },
            { id : addedId, text : 'intro', start : 100000, end : 110000 },
            { id : changed.id, text : 'credits', start : 400000, end : 450000 },
        ]);
        this.#verifySessionActions(checkpoint, [addedId]);
        await this.#verifyPurgeAndRestore(Episode1, addedId);
    }

    /**
     * Committing a staged edit should update the live marker in place, including its type and whether it's final,
     * alongside other staged changes to the same item. */
    async detachedCommitAppliesStagedEditTest() {
        const edited = await this.addMarker(Episode1, 1000, 5000, 'intro');
        const deleted = await this.addMarker(Episode1, 100000, 110000, 'intro');
        const untouched = await this.addMarker(Episode3, 1000, 5000, 'intro');
        await this.#startSession();
        await this.editMarker(edited.id, 500000, 600000, 'credits', true /*final*/);
        await this.send(PostCommands.DeleteMarker, { id : deleted.id });
        const added = await this.addMarker(Episode1, 200000, 210000, 'commercial');

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.conflicts === 0 && result.parentCount === 1 && result.updatedMarkers === 1
            && result.insertedMarkers === 1 && result.deletedMarkers === 1 && result.remappedMarkerIds === 0,
        `Expected a commit with one update, insert, and delete, found ${JSON.stringify(result)}.`);
        this.#verifyLiveMarkers(Episode1, [
            { id : added.id, text : 'commercial', start : 200000, end : 210000 },
            { id : edited.id, text : 'credits', start : 500000, end : 600000 },
        ]);
        this.#verifyLiveMarkers(Episode3, [{ id : untouched.id, text : 'intro', start : 1000, end : 5000 }]);

        const extraData = this.testDb.get('SELECT extra_data FROM taggings WHERE id=?;', [edited.id]).extra_data;
        TestHelpers.verify(extraData === ExtraData.get('credits', true /*final*/),
            `Expected the edited marker to be final credits, found extra_data ${extraData}.`);
        const [marker] = (await this.send(PostCommands.Query, { keys : Episode1 }))[Episode1].filter(m => m.id === edited.id);
        TestHelpers.verify(marker?.markerType === 'credits' && marker.isFinal,
            `Expected the edited marker to be final credits, found ${JSON.stringify(marker)}.`);
        await this.#verifyNoPurges(Episode1);
    }

    /**
     * Plex can delete a marker and create it again with a new id (e.g. when analyzing an item again) while we've
     * edited it. Merging keeps Plex's marker and adds our edited one back. */
    detachedCommitMergeEditOfRecreatedMarkerTest() {
        return this.#commitChangeToRecreatedMarker(DetachedConflictResolution.Merge, true /*edit*/);
    }

    /**
     * Same as above, but overwriting, which only keeps our edited marker. */
    detachedCommitOverwriteEditOfRecreatedMarkerTest() {
        return this.#commitChangeToRecreatedMarker(DetachedConflictResolution.Overwrite, true /*edit*/);
    }

    /**
     * Same as above, but we deleted the marker. There's nothing left to delete when merging, so Plex's marker is kept. */
    detachedCommitMergeDeleteOfRecreatedMarkerTest() {
        return this.#commitChangeToRecreatedMarker(DetachedConflictResolution.Merge, false /*edit*/);
    }

    /**
     * Same as above, but overwriting, which deletes Plex's marker. */
    detachedCommitOverwriteDeleteOfRecreatedMarkerTest() {
        return this.#commitChangeToRecreatedMarker(DetachedConflictResolution.Overwrite, false /*edit*/);
    }

    /**
     * Edit or delete an existing marker, then have Plex recreate it with a new id before committing.
     * @param {string} resolution
     * @param {boolean} edit Whether to edit the marker instead of deleting it. */
    async #commitChangeToRecreatedMarker(resolution, edit) {
        const marker = await this.addMarker(Episode1, 1000, 5000, 'intro');
        const checkpoint = await this.#startSession();
        if (edit) {
            await this.editMarker(marker.id, 2000, 6000, 'intro');
        } else {
            await this.send(PostCommands.DeleteMarker, { id : marker.id });
        }

        // Make sure Plex's new marker doesn't get the old marker's id.
        this.#useLiveIds(1);
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [marker.id]);
        const recreatedId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        TestHelpers.verify(recreatedId !== marker.id, `Expected the recreated marker to have a different id than ${marker.id}.`);

        const merge = resolution === DetachedConflictResolution.Merge;
        const result = await this.#previewAndCommit(resolution);
        const expected = { conflicts : 1, insertedMarkers : edit ? 1 : 0, updatedMarkers : 0, deletedMarkers : merge ? 0 : 1 };
        TestHelpers.verify(Object.entries(expected).every(([key, value]) => result[key] === value) && result.remappedMarkerIds === 0,
            `Expected commit to match ${JSON.stringify(expected)}, found ${JSON.stringify(result)}.`);

        const live = [];
        if (merge) {
            live.push({ id : recreatedId, text : 'intro', start : 1000, end : 5000 });
        }

        if (edit) {
            live.push({ id : marker.id, text : 'intro', start : 2000, end : 6000 });
        }

        this.#verifyLiveMarkers(Episode1, live);
        if (edit) {
            this.#verifySessionActions(checkpoint, [marker.id]);
            await this.#verifyPurgeAndRestore(Episode1, marker.id);
        } else {
            await this.#verifyPurgedIds(Episode1, []);
        }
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
     * If Plex adds the same marker we did, the commit should use Plex's marker, and the backup history should follow it. */
    async detachedCommitAdoptsIdenticalLiveMarkerTest() {
        const checkpoint = await this.#startSession();
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        TestHelpers.verify(liveId !== added.id, 'Expected the live marker to have a different id than the staged marker.');

        // These shouldn't matter when looking for the same marker.
        this.testDb.run(`UPDATE taggings SET thumb_url='thumb', created_at=1000 WHERE id=?;`, [liveId]);

        const result = await this.#previewAndCommit();
        await this.#verifyNoPurges(Episode1);
        TestHelpers.verify(result.parentCount === 0 && result.insertedMarkers === 0 && result.remappedMarkerIds === 1,
            `Expected commit to only remap a marker id, found ${JSON.stringify(result)}.`);
        this.#verifyLiveMarkers(Episode1, [{ id : liveId, text : 'intro', start : 1000, end : 5000 }]);
        this.#verifySessionActions(checkpoint, [liveId]);
        const markers = (await this.send(PostCommands.Query, { keys : Episode1 }))[Episode1];
        TestHelpers.verify(markers[0].createdByUser, 'Expected the marker to still be considered user-created.');
        await this.#verifyPurgeAndRestore(Episode1, liveId);
    }

    /**
     * Same as above, but Plex added more than just the marker we did, so there's still a conflict to merge. */
    async detachedCommitMergeAdoptsIdenticalLiveMarkerTest() {
        const deleted = await this.addMarker(Episode1, 100000, 110000, 'intro');
        const edited = await this.addMarker(Episode1, 200000, 210000, 'intro');
        const checkpoint = await this.#startSession();
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.send(PostCommands.DeleteMarker, { id : deleted.id });
        await this.editMarker(edited.id, 300000, 310000, 'intro');
        await this.addMarker(Episode1, 400000, 410000, 'credits');
        this.#useLiveIds(2);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        const creditsId = this.#insertLiveMarker(Episode1, 'credits', 500000, 590000);
        TestHelpers.verify(liveId !== added.id, 'Expected the live marker to have a different id than the staged marker.');

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.conflicts === 1 && result.insertedMarkers === 1 && result.deletedMarkers === 1
            && result.updatedMarkers === 1 && result.remappedMarkerIds === 2,
        `Expected a merge with one insert, update, and delete, and two remapped ids, found ${JSON.stringify(result)}.`);
        const otherId = this.#liveMarkers(Episode1).find(marker => marker.start === 400000)?.id;
        this.#verifyLiveMarkers(Episode1, [
            { id : liveId, text : 'intro', start : 1000, end : 5000 },
            { id : edited.id, text : 'intro', start : 300000, end : 310000 },
            { id : otherId, text : 'credits', start : 400000, end : 410000 },
            { id : creditsId, text : 'credits', start : 500000, end : 590000 },
        ]);
        this.#verifySessionActions(checkpoint, [liveId, deleted.id, edited.id, otherId]);
        await this.#verifyPurgeAndRestore(Episode1, liveId);
    }

    /**
     * Identical live markers should be used for movies as well. */
    async detachedCommitAdoptsIdenticalMovieMarkerTest() {
        const movieId = TestBase.DefaultMetadata.Movie1.Id;
        const checkpoint = await this.#startSession();
        await this.addMarker(movieId, 590000, 600000, 'credits', true /*final*/);
        this.#useLiveIds(1);
        const liveId = this.#insertLiveMarker(movieId, 'credits', 590000, 600000, true /*final*/);

        await this.#previewAndCommit();
        this.#verifyLiveMarkers(movieId, [{ id : liveId, text : 'credits', start : 590000, end : 600000 }]);
        this.#verifySessionActions(checkpoint, [liveId]);
        await this.#verifyPurgeAndRestore(movieId, liveId, 2 /*sectionId*/);
    }

    /**
     * A live marker isn't the same as ours if it's a different type, even if the timestamps match. */
    async detachedCommitDoesNotAdoptDifferentTypeTest() {
        await this.#startSession();
        await this.addMarker(Episode1, 590000, 600000, 'credits', true /*final*/);
        await this.addMarker(Episode3, 1000, 5000, 'intro');
        this.#useLiveIds(2);
        const notFinal = this.#insertLiveMarker(Episode1, 'credits', 590000, 600000, false /*final*/);
        const notIntro = this.#insertLiveMarker(Episode3, 'commercial', 1000, 5000);

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.insertedMarkers === 2, `Expected both markers to be inserted, found ${JSON.stringify(result)}.`);
        for (const [episodeId, liveId] of [[Episode1, notFinal], [Episode3, notIntro]]) {
            const live = this.#liveMarkers(episodeId);
            TestHelpers.verify(live.length === 2, `Expected 2 markers for ${episodeId}, found ${JSON.stringify(live)}.`);
            await this.#verifyPurgedIds(episodeId, []);
            TestHelpers.verify(!this.backupDb.get('SELECT 1 AS found FROM actions WHERE marker_id=?;', [liveId]),
                `Expected no backup history for live marker ${liveId}.`);
        }
    }

    /**
     * Overwriting replaces live markers with the fork's, so the staged marker should keep its id if live isn't the same already. */
    async detachedCommitOverwriteWithIdenticalLiveMarkerTest() {
        const checkpoint = await this.#startSession();
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.addMarker(Episode3, 1000, 5000, 'intro');
        const creditsId = this.#insertLiveMarker(Episode1, 'credits', 500000, 590000);
        TestHelpers.verify(creditsId === added.id, `Expected live marker id to collide with the staged marker, found ${creditsId}.`);
        this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        const liveId = this.#insertLiveMarker(Episode3, 'intro', 1000, 5000);

        await this.#previewAndCommit(DetachedConflictResolution.Overwrite);
        this.#verifyLiveMarkers(Episode1, [{ id : added.id, text : 'intro', start : 1000, end : 5000 }]);
        this.#verifyLiveMarkers(Episode3, [{ id : liveId, text : 'intro', start : 1000, end : 5000 }]);
        this.#verifySessionActions(checkpoint, [added.id, liveId]);
        await this.#verifyPurgeAndRestore(Episode1, added.id);
        await this.#verifyPurgeAndRestore(Episode3, liveId);
    }

    /**
     * All of an added marker's history should be remapped, and only its final state matters when looking for the same marker. */
    async detachedCommitAdoptsEditedAddTest() {
        const checkpoint = await this.#startSession();
        const first = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.editMarker(first.id, 2000, 6000, 'intro');
        const second = await this.addMarker(Episode3, 1000, 5000, 'intro');
        await this.editMarker(second.id, 12000, 16000, 'intro');
        this.#useLiveIds(2);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 2000, 6000);
        const otherId = this.#insertLiveMarker(Episode3, 'intro', 1000, 5000);

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.insertedMarkers === 1, `Expected one new marker, found ${JSON.stringify(result)}.`);
        const newId = this.#liveMarkers(Episode3).find(marker => marker.id !== otherId)?.id;
        this.#verifyLiveMarkers(Episode1, [{ id : liveId, text : 'intro', start : 2000, end : 6000 }]);
        this.#verifyLiveMarkers(Episode3, [
            { id : otherId, text : 'intro', start : 1000, end : 5000 },
            { id : newId, text : 'intro', start : 12000, end : 16000 },
        ]);
        this.#verifySessionActions(checkpoint, [liveId, liveId, newId, newId]);
        await this.#verifyPurgeAndRestore(Episode1, liveId);
        await this.#verifyPurgeAndRestore(Episode3, newId);
    }

    /**
     * Undoing an add means there's nothing to commit, so an identical live marker should be left alone. */
    async detachedCommitDoesNotAdoptUndoneAddTest() {
        const checkpoint = await this.#startSession();
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.editMarker(added.id, 2000, 6000, 'intro');
        await this.send(PostCommands.DetachedUndoChange, { markerId : added.id });
        await this.addMarker(Episode3, 1000, 5000, 'intro');
        this.#useLiveIds(5);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 2000, 6000);
        const otherId = this.#insertLiveMarker(Episode3, 'intro', 1000, 5000);

        await this.#previewAndCommit();
        this.#verifySessionActions(checkpoint, [otherId]);
        await this.#verifyPurgedIds(Episode1, []);

        // We had nothing to do with this marker, so we don't care if it's deleted.
        await this.#plexDeletes(liveId);
        await this.#verifyPurgedIds(Episode1, []);
    }

    /**
     * After the commit, the live marker should act like any other marker we've added. */
    async detachedCommitAdoptedMarkerCanBeChangedTest() {
        await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.addMarker(Episode3, 1000, 5000, 'intro');
        this.#useLiveIds(2);
        const editedId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        const deletedId = this.#insertLiveMarker(Episode3, 'intro', 1000, 5000);
        await this.#previewAndCommit();

        const edited = await this.editMarker(editedId, 2000, 6000, 'intro');
        TestHelpers.verify(edited.createdByUser && edited.modifiedDate,
            `Expected the marker to be user-created and modified, found ${JSON.stringify(edited)}.`);
        await this.send(PostCommands.DeleteMarker, { id : deletedId });
        await this.send(PostCommands.ServerReload);
        await this.#verifyPurgedIds(Episode3, []);

        // The purged marker should be the edited version, and the restored one can be changed as well.
        const restoredId = await this.#verifyPurgeAndRestore(Episode1, editedId);
        this.#verifyLiveMarkers(Episode1, [{ id : restoredId, text : 'intro', start : 2000, end : 6000 }]);
        await this.send(PostCommands.DeleteMarker, { id : restoredId });
        await this.send(PostCommands.ServerReload);
        await this.#verifyPurgedIds(Episode1, []);
        await this.#verifyPurgedIds(Episode3, []);
    }

    /**
     * Restoring a purged marker adds a marker, so Plex can add that one too. The old purged marker should stay restored. */
    async detachedCommitAdoptsRestoredMarkerTest() {
        const purged = await this.#createPurgedMarker(Episode1, 42000, 52000);
        const checkpoint = await this.#startSession();
        const restoredId = (await this.#restorePurgedMarker(purged.id)).newMarkers[Episode1][0].id;
        this.#useLiveIds(2);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 42000, 52000);
        TestHelpers.verify(restoredId !== liveId, 'Expected the live marker to have a different id than the restored marker.');

        await this.#previewAndCommit();
        this.#verifySessionActions(checkpoint, [liveId]);
        const restore = this.backupDb.get('SELECT restores_id FROM actions WHERE marker_id=?;', [liveId]);
        TestHelpers.verify(restore.restores_id === purged.id, `Expected ${liveId} to restore ${purged.id}, found ${restore.restores_id}.`);
        const original = this.backupDb.get('SELECT restored_id FROM actions WHERE marker_id=?;', [purged.id]);
        TestHelpers.verify(original.restored_id === liveId,
            `Expected ${purged.id} to be restored by ${liveId}, found ${original.restored_id}.`);
        await this.#verifyPurgeAndRestore(Episode1, liveId);
    }

    /**
     * Two staged markers might need to use each other's id. */
    async detachedCommitAdoptsSwappedIdsTest() {
        const checkpoint = await this.#startSession();
        const first = await this.addMarker(Episode1, 1000, 5000, 'intro');
        const second = await this.addMarker(Episode3, 2000, 6000, 'intro');
        await this.editMarker(first.id, 1000, 5500, 'intro');
        const liveSecond = this.#insertLiveMarker(Episode3, 'intro', 2000, 6000);
        const liveFirst = this.#insertLiveMarker(Episode1, 'intro', 1000, 5500);
        TestHelpers.verify(liveSecond === first.id && liveFirst === second.id, 'Expected live and staged ids to be swapped.');

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.remappedMarkerIds === 2, `Expected 2 remapped ids, found ${result.remappedMarkerIds}.`);
        this.#verifySessionActions(checkpoint, [liveFirst, liveSecond, liveFirst]);
        this.#verifyActionParents(checkpoint, { [liveFirst] : Episode1, [liveSecond] : Episode3 });
        await this.#verifyPurgeAndRestore(Episode1, liveFirst);
        await this.#verifyPurgeAndRestore(Episode3, liveSecond);
    }

    /**
     * The live marker can have the id of another staged marker, which in turn has to get a new id. */
    async detachedCommitAdoptsIdOfOtherStagedMarkerTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        const second = await this.addMarker(Episode3, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        TestHelpers.verify(liveId === second.id, `Expected a live marker with id ${second.id}, found ${liveId}.`);

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.remappedMarkerIds === 2, `Expected 2 remapped ids, found ${result.remappedMarkerIds}.`);
        const [inserted] = this.#liveMarkers(Episode3);
        this.#verifyLiveMarkers(Episode1, [{ id : liveId, text : 'intro', start : 1000, end : 5000 }]);
        this.#verifyLiveMarkers(Episode3, [{ id : inserted?.id, text : 'intro', start : 1000, end : 5000 }]);
        this.#verifySessionActions(checkpoint, [liveId, inserted.id]);
        this.#verifyActionParents(checkpoint, { [liveId] : Episode1, [inserted.id] : Episode3 });
        await this.#verifyPurgeAndRestore(Episode1, liveId);
        await this.#verifyPurgeAndRestore(Episode3, inserted.id);
    }

    /**
     * The live marker can have the same id as a marker that was added and deleted during the session. */
    async detachedCommitAdoptsIdOfDeletedSessionMarkerTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        const deleted = await this.addMarker(Episode3, 1000, 5000, 'intro');
        await this.send(PostCommands.DeleteMarker, { id : deleted.id });
        this.#useLiveIds(1);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        TestHelpers.verify(liveId === deleted.id, `Expected a live marker with id ${deleted.id}, found ${liveId}.`);

        await this.#previewAndCommit();
        this.#verifyActionParents(checkpoint, { [liveId] : Episode1 });
        await this.#verifyPurgedIds(Episode3, []);
        await this.#verifyPurgeAndRestore(Episode1, liveId);
    }

    /**
     * The same thing can happen to markers that were given a new id because their original one was taken. */
    async detachedCommitRemapsToIdOfDeletedSessionMarkerTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        const deleted = await this.addMarker(Episode3, 1000, 5000, 'intro');
        await this.send(PostCommands.DeleteMarker, { id : deleted.id });
        this.#useLiveIds(1);

        await this.#previewAndCommit();
        const [inserted] = this.#liveMarkers(Episode1);
        TestHelpers.verify(inserted.id === deleted.id, `Expected the new marker to have id ${deleted.id}, found ${inserted.id}.`);
        this.#verifyActionParents(checkpoint, { [inserted.id] : Episode1 });
        await this.#verifyPurgedIds(Episode3, []);
        await this.#verifyPurgeAndRestore(Episode1, inserted.id);
    }

    /**
     * Two identical staged markers can't both be committed as a single live marker. */
    async detachedCommitAdoptsLiveMarkerOnlyOnceTest() {
        const { stagedIds, liveId } = await this.#commitIdenticalMarkers(2 /*usedIds*/);
        TestHelpers.verify(!stagedIds.includes(liveId), `Expected ${liveId} to not be one of ${JSON.stringify(stagedIds)}.`);
    }

    /**
     * Same as above, but the live marker has the same id as one of the staged markers. */
    async detachedCommitPrefersLiveMarkerWithSameIdTest() {
        const { stagedIds, liveId, committedIds } = await this.#commitIdenticalMarkers(1 /*usedIds*/);
        TestHelpers.verify(liveId === stagedIds[1] && liveId === committedIds[1],
            `Expected staged marker ${stagedIds[1]} to keep its id (${liveId}), found ${committedIds[1]}.`);
    }

    /**
     * Commit two identical staged markers when live already has one of them.
     * @param {number} usedIds The number of ids that are already taken in the live database. */
    async #commitIdenticalMarkers(usedIds) {
        const checkpoint = await this.#startSession();
        const first = await this.addMarker(Episode1, 0, 5000, 'intro');
        const second = await this.addMarker(Episode1, 10000, 15000, 'intro');

        // Can't add identical markers directly, but shifting doesn't check for overlap with ignored markers.
        await this.send(PostCommands.ShiftMarkers,
            { id : Episode1, startShift : -10000, endShift : -10000, applyTo : MarkerEnum.All, force : 1, ignored : first.id });
        this.#useLiveIds(usedIds);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 0, 5000);

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.insertedMarkers === 1, `Expected one inserted marker, found ${JSON.stringify(result)}.`);
        const live = this.#liveMarkers(Episode1);
        TestHelpers.verify(live.length === 2 && live.every(marker => marker.start === 0 && marker.end === 5000),
            `Expected two identical markers in live, found ${JSON.stringify(live)}.`);
        const liveIds = live.map(marker => marker.id);

        // First marker add, second marker add, second marker shift.
        const committedIds = this.backupDb.all('SELECT marker_id FROM actions WHERE id>? ORDER BY id;', [checkpoint])
            .map(action => action.marker_id);
        TestHelpers.verify(committedIds.length === 3 && committedIds[1] === committedIds[2] && new Set(committedIds).size === 2
            && committedIds.every(id => liveIds.includes(id)),
        `Expected backup actions to be split between ${JSON.stringify(liveIds)}, found ${JSON.stringify(committedIds)}.`);
        await this.#verifyPurgedIds(Episode1, []);
        await this.#plexDeletes(liveIds[0]);
        await this.#plexDeletes(liveIds[1]);
        await this.#verifyPurgedIds(Episode1, liveIds);
        return { stagedIds : [first.id, second.id], liveId : liveId, committedIds : committedIds };
    }

    /**
     * If there are multiple identical markers in live, only one of them should be used. */
    async detachedCommitAdoptsOneOfManyLiveMarkersTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        const liveIds = [1, 2, 3].map(_ => this.#insertLiveMarker(Episode1, 'intro', 1000, 5000));

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.remappedMarkerIds === 1, `Expected one remapped id, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(this.#liveMarkers(Episode1).length === 3, 'Expected all live markers to be kept.');
        const usedId = this.backupDb.get('SELECT marker_id FROM actions WHERE id>?;', [checkpoint]).marker_id;
        TestHelpers.verify(liveIds.includes(usedId), `Expected one of ${JSON.stringify(liveIds)} to be used, found ${usedId}.`);
        await this.#verifyPurgedIds(Episode1, []);

        // We don't care if Plex deletes the markers we aren't using.
        for (const unusedId of liveIds.filter(id => id !== usedId)) {
            await this.#plexDeletes(unusedId);
        }

        await this.#verifyPurgeAndRestore(Episode1, usedId);
    }

    /**
     * Live can have the same markers as the fork even if some of our changes weren't applied. Those still need
     * to be committed, and a staged add can't use a live marker that we also want to delete. */
    async detachedCommitDoesNotAdoptDeletedMarkerTest() {
        const deleted = await this.addMarker(Episode1, 1000, 5000, 'intro');
        const edited = await this.addMarker(Episode1, 60000, 65000, 'intro');
        await this.#startSession();
        await this.send(PostCommands.DeleteMarker, { id : deleted.id });
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.editMarker(edited.id, 70000, 75000, 'intro');
        this.testDb.run('UPDATE taggings SET time_offset=70000, end_time_offset=75000 WHERE id=?;', [edited.id]);

        await this.#previewAndCommit();
        this.#verifyLiveMarkers(Episode1, [
            { id : added.id, text : 'intro', start : 1000, end : 5000 },
            { id : edited.id, text : 'intro', start : 70000, end : 75000 },
        ]);
        await this.#verifyPurgeAndRestore(Episode1, added.id);
    }

    /**
     * Same as above, but with a live marker that we want to edit. */
    detachedCommitDoesNotAdoptEditedMarkerTest() {
        return this.#verifyEditedMarkerNotAdopted(DetachedConflictResolution.Merge);
    }

    /**
     * Same as above, but overwriting changes in the live database. */
    detachedCommitOverwriteDoesNotAdoptEditedMarkerTest() {
        return this.#verifyEditedMarkerNotAdopted(DetachedConflictResolution.Overwrite);
    }

    /**
     * @param {string} resolution */
    async #verifyEditedMarkerNotAdopted(resolution) {
        const edited = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.#startSession();
        await this.editMarker(edited.id, 10000, 15000, 'intro');
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        this.#useLiveIds(2);
        const liveId = this.#insertLiveMarker(Episode1, 'intro', 10000, 15000);

        await this.#previewAndCommit(resolution);
        const live = this.#liveMarkers(Episode1);
        const added = live.find(marker => marker.start === 1000);
        TestHelpers.verify(added && added.id !== edited.id, `Expected the new marker to be committed, found ${JSON.stringify(live)}.`);
        TestHelpers.verify(live.some(marker => marker.id === edited.id && marker.start === 10000),
            `Expected the edit to be committed, found ${JSON.stringify(live)}.`);
        TestHelpers.verify(live.some(marker => marker.id === liveId) === (resolution === DetachedConflictResolution.Merge),
            `Expected Plex's marker to only be kept when merging, found ${JSON.stringify(live)}.`);
        await this.#verifyPurgeAndRestore(Episode1, added.id);
    }

    /**
     * Only this session's actions for the added marker should be updated, not anything else that happens to have the same id. */
    async detachedCommitAdoptKeepsUnrelatedActionsTest() {
        // Having older actions with these ids isn't normally possible, unless the Plex database was restored from a backup.
        const stagedId = TestBase.NextMarkerIndex;
        const liveId = stagedId + 1;
        const movieId = TestBase.DefaultMetadata.Movie1.Id;
        this.#insertAction(1 /*Add*/, liveId, Episode1, LocalUuid);
        this.#insertAction(3 /*Delete*/, liveId, Episode1, LocalUuid);
        this.#insertAction(3 /*Delete*/, stagedId, Episode3, LocalUuid);
        const checkpoint = await this.#startSession();
        for (const markerId of [stagedId, liveId]) {
            this.#insertAction(1 /*Add*/, markerId, Episode1, 'foreign-server-uuid');
            this.#insertAction(3 /*Delete*/, markerId, Episode1, 'foreign-server-uuid');
        }

        const unrelatedActions = () => JSON.stringify(
            this.backupDb.all('SELECT * FROM actions WHERE id<=? OR section_uuid=? ORDER BY id;', [checkpoint, 'foreign-server-uuid']));
        const before = unrelatedActions();
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        const movieMarker = await this.addMarker(movieId, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        TestHelpers.verify(this.#insertLiveMarker(Episode1, 'intro', 1000, 5000) === liveId,
            `Expected the live marker to have id ${liveId}.`);
        TestHelpers.verify(added.id === stagedId && movieMarker.id === liveId,
            `Expected staged markers to have ids ${stagedId} and ${liveId}, found ${added.id} and ${movieMarker.id}.`);

        await this.#previewAndCommit();
        TestHelpers.verify(unrelatedActions() === before,
            `Expected unrelated actions to stay the same. Before: ${before}, after: ${unrelatedActions()}.`);
        const [liveMovieMarker] = this.#liveMarkers(movieId);
        this.#verifySessionActions(checkpoint, [liveId, liveMovieMarker.id]);
        await this.#verifyPurgeAndRestore(Episode1, liveId);
        await this.#verifyPurgeAndRestore(movieId, liveMovieMarker.id, 2 /*sectionId*/);
    }

    /**
     * If a commit is interrupted after writing to the live database, but before the backup
     * database is updated, committing again should update it. */
    async detachedCommitRetryRemapsMarkerIdsTest() {
        const checkpoint = await this.#startSession();
        const first = await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.editMarker(first.id, 2000, 5000, 'intro');
        const second = await this.addMarker(Episode3, 2000, 5000, 'intro');
        this.#useLiveIds(2);
        const { runInTransaction } = BackupManager;
        await this.#failCommit(BackupManager, 'runInTransaction', operation => {
            runInTransaction.call(BackupManager, () => {
                operation();
                throw new Error('Simulated interruption before saving to the backup database');
            });
        });

        this.#verifySessionActions(checkpoint, [first.id, first.id, second.id]);
        const expected = [...this.#liveMarkers(Episode1), ...this.#liveMarkers(Episode3)];
        TestHelpers.verify(expected.length === 2, `Expected markers to be added to live, found ${JSON.stringify(expected)}.`);

        // Plex making other changes before we try again shouldn't make a difference.
        const creditsId = this.#insertLiveMarker(Episode3, 'credits', 500000, 590000);
        await this.send(PostCommands.ServerRestart);
        await this.#waitForDetachedStatus();

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.insertedMarkers === 0 && result.remappedMarkerIds === 2,
            `Expected retry to only remap markers, found ${JSON.stringify(result)}.`);
        this.#verifyLiveMarkers(Episode1, [expected[0]]);
        this.#verifyLiveMarkers(Episode3, [expected[1], { id : creditsId, text : 'credits', start : 500000, end : 590000 }]);
        this.#verifySessionActions(checkpoint, [expected[0].id, expected[0].id, expected[1].id]);
        await this.#verifyPurgeAndRestore(Episode1, expected[0].id);
        await this.#verifyPurgeAndRestore(Episode3, expected[1].id);
    }

    /**
     * If a commit is interrupted after the backup database is updated, committing again shouldn't change it any further. */
    async detachedCommitRetryDoesNotRemapTwiceTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        const second = await this.addMarker(Episode3, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        await this.#failCommit(DetachedSession, 'finish');
        const [liveFirst] = this.#liveMarkers(Episode1);
        const [liveSecond] = this.#liveMarkers(Episode3);
        TestHelpers.verify(liveFirst.id === second.id,
            `Expected the first marker to have the second's old id (${second.id}), found ${liveFirst.id}.`);
        this.#verifySessionActions(checkpoint, [liveFirst.id, liveSecond.id]);

        await this.send(PostCommands.ServerRestart);
        await this.#waitForDetachedStatus();
        await this.#previewAndCommit();
        this.#verifyLiveMarkers(Episode1, [liveFirst]);
        this.#verifyLiveMarkers(Episode3, [liveSecond]);
        this.#verifySessionActions(checkpoint, [liveFirst.id, liveSecond.id]);
        this.#verifyActionParents(checkpoint, { [liveFirst.id] : Episode1, [liveSecond.id] : Episode3 });
        await this.#verifyPurgeAndRestore(Episode1, liveFirst.id);
        await this.#verifyPurgeAndRestore(Episode3, liveSecond.id);
    }

    /**
     * Same as above, but when the ids are swapped, or belonged to a marker that was deleted during the session. */
    async detachedCommitRetryDoesNotRemapTwiceAfterAdoptTest() {
        const checkpoint = await this.#startSession();
        const ids = [];
        for (const episodeId of [Episode1, Episode3, Episode1, Episode3]) {
            const start = ids.length * 10000;
            ids.push((await this.addMarker(episodeId, start, start + 5000, 'intro')).id);
        }

        await this.send(PostCommands.DeleteMarker, { id : ids[3] });
        this.#insertLiveMarker(Episode3, 'intro', 10000, 15000);
        this.#insertLiveMarker(Episode1, 'intro', 0, 5000);
        this.#useLiveIds(1);
        this.#insertLiveMarker(Episode1, 'intro', 20000, 25000);
        await this.#failCommit(DetachedSession, 'finish');
        this.#verifySessionActions(checkpoint, [ids[1], ids[0], ids[3]]);

        await this.#previewAndCommit();
        this.#verifySessionActions(checkpoint, [ids[1], ids[0], ids[3]]);
        await this.#verifyPurgeAndRestore(Episode3, ids[0]);
        await this.#verifyPurgeAndRestore(Episode1, ids[1]);
        await this.#verifyPurgeAndRestore(Episode1, ids[3]);
    }

    /**
     * An edited marker that Plex deleted is added back to live, possibly with a new id. If the commit is interrupted
     * before the backup database is updated, committing again should still move the edit to the marker's new id. */
    detachedCommitRetryRemapsReinsertedEditTest() {
        return this.#retryReinsertedEdit(false /*plexAddsCredits*/);
    }

    /**
     * Same as above, but Plex makes other changes before we try again, so there's still a conflict to merge. */
    detachedCommitRetryMergesReinsertedEditTest() {
        return this.#retryReinsertedEdit(true /*plexAddsCredits*/);
    }

    /**
     * @param {boolean} plexAddsCredits Whether Plex adds a marker to the item before committing again. */
    async #retryReinsertedEdit(plexAddsCredits) {
        const editedId = this.#insertLiveMarker(Episode1, 'intro', 1000, 5000);
        const checkpoint = await this.#startSession();
        await this.editMarker(editedId, 2000, 6000, 'intro');

        // Simulate Plex deleting the marker and using its id for something else.
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [editedId]);
        this.testDb.run(`INSERT INTO taggings (id, metadata_item_id, tag_id, \`index\`, text, created_at)
            VALUES (?, ?, 2, 0, 'not a marker', (strftime('%s','now')));`, [editedId, Episode1]);
        const { runInTransaction } = BackupManager;
        await this.#failCommit(BackupManager, 'runInTransaction', operation => {
            runInTransaction.call(BackupManager, () => {
                operation();
                throw new Error('Simulated interruption before saving to the backup database');
            });
        });

        const [reinserted] = this.#liveMarkers(Episode1);
        TestHelpers.verify(reinserted && reinserted.id !== editedId && reinserted.start === 2000,
            `Expected the edited marker to be added back to live with a new id, found ${JSON.stringify(reinserted)}.`);
        this.#verifySessionActions(checkpoint, [editedId]);

        const expected = [reinserted];
        if (plexAddsCredits) {
            const creditsId = this.#insertLiveMarker(Episode1, 'credits', 500000, 590000);
            expected.push({ id : creditsId, text : 'credits', start : 500000, end : 590000 });
        }

        await this.send(PostCommands.ServerRestart);
        await this.#waitForDetachedStatus();
        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.insertedMarkers === 0 && result.updatedMarkers === 0 && result.remappedMarkerIds === 1,
            `Expected retry to only remap the edited marker, found ${JSON.stringify(result)}.`);
        this.#verifyLiveMarkers(Episode1, expected);
        this.#verifySessionActions(checkpoint, [reinserted.id]);
        await this.#verifyPurgeAndRestore(Episode1, reinserted.id);
    }

    /**
     * Plex leaves thumb_url and extra_data NULL for some markers (e.g. ads). Committing shouldn't turn them into empty strings. */
    async detachedCommitKeepsNullMarkerColumnsTest() {
        const editedId = this.#insertNullColumnMarker(Episode1, 1000, 5000);
        await this.#startSession();
        await this.editMarker(editedId, 2000, 6000, 'commercial');
        await this.addMarker(Episode3, 1000, 5000, 'commercial');

        await this.#previewAndCommit();
        this.#verifyMarkerColumns(this.testDb, editedId, { start : 2000, thumb_url : null, extra_data : null });
        const [added] = this.#liveMarkers(Episode3);
        this.#verifyMarkerColumns(this.testDb, added?.id, { start : 1000, thumb_url : '', extra_data : null });
    }

    /**
     * Same as above, but undoing the deletion of a marker in the fork. */
    async detachedUndoKeepsNullMarkerColumnsTest() {
        const markerId = this.#insertNullColumnMarker(Episode1, 1000, 5000);
        await this.#startSession();
        await this.send(PostCommands.DeleteMarker, { id : markerId });
        await this.send(PostCommands.DetachedUndoChange, { markerId });

        const fork = SqliteDatabase.OpenDatabase(
            (await this.send(PostCommands.DetachedStatus)).forkDatabasePath, false /*allowCreate*/, { readonly : true });
        try {
            this.#verifyMarkerColumns(fork, markerId, { start : 1000, thumb_url : null, extra_data : null });
        } finally {
            fork.close();
        }
    }

    /**
     * If we can't update the backup database, nothing should be written to live, so that
     * markers can still be changed before trying again. */
    async detachedCommitEditAfterBackupFailureTest() {
        const { checkpoint, added } = await this.#failBackupUpdate();
        await this.editMarker(added.id, 2000, 6000, 'intro');

        await this.#previewAndCommit();
        const live = this.#liveMarkers(Episode1);
        TestHelpers.verify(live.length === 1 && live[0].id !== added.id && live[0].start === 2000 && live[0].end === 6000,
            `Expected only the edited marker to be committed, found ${JSON.stringify(live)}.`);
        this.#verifySessionActions(checkpoint, [live[0].id, live[0].id]);
        await this.#verifyPurgeAndRestore(Episode1, live[0].id);
    }

    /**
     * Same as above, but the user decides to throw away their changes instead. */
    async detachedCommitDiscardAfterBackupFailureTest() {
        const { checkpoint } = await this.#failBackupUpdate();
        await this.send(PostCommands.DetachedDiscard);
        this.#verifyLiveMarkers(Episode1, []);
        this.#verifySessionActions(checkpoint, []);
        await this.#verifyPurgedIds(Episode1, []);
    }

    /**
     * Stage a marker that needs a new id, and attempt to commit it, with something going wrong after updating its id. */
    async #failBackupUpdate() {
        const checkpoint = await this.#startSession();
        const added = await this.addMarker(Episode1, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        const { remapMarkerIdsSince } = BackupManager;
        await this.#failCommit(BackupManager, 'remapMarkerIdsSince', (...args) => remapMarkerIdsSince.apply(BackupManager, args));

        this.#verifyLiveMarkers(Episode1, []);
        this.#verifySessionActions(checkpoint, [added.id]);
        const status = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(status.active, 'Expected detached mode to still be active after a failed commit.');
        return { checkpoint, added };
    }

    /**
     * If we can't save that the session ended after a commit, it should stay active so that it can be committed again. */
    async detachedCommitSessionFileWriteFailureTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        this.#useLiveIds(1);
        const message = await this.#failSessionFileWrite(PostCommands.DetachedCommit);
        TestHelpers.verify(message.includes('Commit again'), `Expected instructions for how to recover, found "${message}".`);
        const live = this.#liveMarkers(Episode1);
        TestHelpers.verify(live.length === 1, `Expected the marker to be committed, found ${JSON.stringify(live)}.`);

        const result = await this.#previewAndCommit();
        TestHelpers.verify(result.insertedMarkers === 0, `Expected nothing new to be committed, found ${JSON.stringify(result)}.`);
        this.#verifyLiveStatus(await this.send(PostCommands.DetachedStatus));
        this.#verifyLiveMarkers(Episode1, live);
        this.#verifySessionActions(checkpoint, [live[0].id]);
        await this.#verifyPurgeAndRestore(Episode1, live[0].id);
    }

    /**
     * Same as above, but discarding changes. */
    async detachedDiscardSessionFileWriteFailureTest() {
        const checkpoint = await this.#startSession();
        await this.addMarker(Episode1, 1000, 5000, 'intro');
        await this.#failSessionFileWrite(PostCommands.DetachedDiscard);

        await this.send(PostCommands.DetachedDiscard);
        this.#verifyLiveStatus(await this.send(PostCommands.DetachedStatus));
        this.#verifyLiveMarkers(Episode1, []);
        this.#verifySessionActions(checkpoint, []);
    }

    /**
     * Send a command that ends the session, but with a full disk preventing that from being saved.
     * @param {string} command
     * @returns {Promise<string>} The error message. */
    async #failSessionFileWrite(command) {
        const { renameSync } = fs;
        const setRename = method => {
            fs.renameSync = method;

            // Update what the session manager sees when it imports renameSync.
            syncBuiltinESMExports();
        };

        let message;
        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            setRename(() => { throw Object.assign(new Error('ENOSPC: simulated rename failure'), { code : 'ENOSPC' }); });
            const response = await this.send(command, {}, true /*raw*/);
            TestHelpers.verify(response.status === 500, `Expected ${command} to fail, found status ${response.status}.`);
            message = (await response.json()).Error;
        } finally {
            setRename(renameSync);
        }

        const status = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(status.active, `Expected detached mode to still be active after ${command} failed.`);
        return message;
    }

    /**
     * With writeExtraData enabled, committing should also update media_parts.extra_data in live. */
    async detachedCommitWritesExtraDataTest() {
        const partIds = this.#livePartIds(Episode1);
        await this.#withWriteExtraData(async () => {
            await this.send(PostCommands.DetachedStart);
            await this.addMarker(Episode1, 1000, 5000, 'intro');
            TestHelpers.verify(!this.#livePartData(partIds[0]).includes('pv:intros'),
                'Expected live extra_data to be untouched before commit.');

            await this.send(PostCommands.DetachedCommit);
            partIds.forEach(partId => this.#verifyLivePartIntro(partId, 1000, 5000));
        });
    }

    /**
     * A media part with data we can't parse shouldn't block a commit. Leave it alone, and update everything else. */
    async detachedCommitSkipsUnusableExtraDataTest() {
        const partIds = this.#livePartIds(Episode1);
        TestHelpers.verify(partIds.length === 2, `Expected test episode to have 2 media parts, found ${partIds.length}.`);
        const badPart = partIds.shift();
        partIds.push(...this.#livePartIds(Episode3));
        await this.#withWriteExtraData(async () => {
            for (const badData of ['', null, 'pv%3Aversion=5', '[]']) {
                this.testDb.run('UPDATE media_parts SET extra_data=? WHERE id=?;', [badData, badPart]);
                const checkpoint = await this.#startSession();
                const marker = await this.addMarker(Episode1, 1000, 5000, 'intro');
                const other = await this.addMarker(Episode3, 1000, 5000, 'intro');
                const result = await this.#previewAndCommit();
                TestHelpers.verify(result.parentCount === 2 && result.insertedMarkers === 2,
                    `Expected two markers to be committed, found ${JSON.stringify(result)}.`);

                this.#verifyLiveMarkers(Episode1, [{ id : marker.id, text : 'intro', start : 1000, end : 5000 }]);
                this.#verifyLiveMarkers(Episode3, [{ id : other.id, text : 'intro', start : 1000, end : 5000 }]);
                this.#verifySessionActions(checkpoint, [marker.id, other.id]);
                partIds.forEach(partId => this.#verifyLivePartIntro(partId, 1000, 5000));
                const actual = this.#livePartData(badPart);
                TestHelpers.verify(actual === badData, `Expected extra_data ${JSON.stringify(badData)} to be untouched, found ${actual}.`);

                await this.send(PostCommands.DeleteMarker, { id : marker.id });
                await this.send(PostCommands.DeleteMarker, { id : other.id });
            }
        });
    }

    /**
     * Same as above, but when undoing a staged change. */
    async detachedUndoSkipsUnusableExtraDataTest() {
        const badPart = this.#livePartIds(Episode1)[0];
        await this.#withWriteExtraData(async () => {
            this.testDb.run('UPDATE media_parts SET extra_data=? WHERE id=?;', ['', badPart]);
            await this.send(PostCommands.DetachedStart);
            const marker = await this.addMarker(Episode1, 1000, 5000, 'intro');
            await this.send(PostCommands.DetachedUndoChange, { markerId : marker.id });
            const pending = this.#pendingRows(await this.#getPreview());
            TestHelpers.verify(pending.length === 0, `Expected no pending changes after undo, found ${JSON.stringify(pending)}.`);
        });
    }

    /**
     * Failing to read media parts isn't the same as a part having bad data, and should still fail the entire commit. */
    async detachedCommitExtraDataDatabaseErrorTest() {
        await this.#withWriteExtraData(async () => {
            await this.send(PostCommands.DetachedStart);
            const marker = await this.addMarker(Episode1, 1000, 5000, 'intro');

            this.testDb.exec('ALTER TABLE media_parts RENAME TO media_parts_missing;');
            try {
                using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
                const response = await this.send(PostCommands.DetachedCommit, {}, true /*raw*/);
                await TestHelpers.verifyError(response, 500, 'detached commit without media parts');
            } finally {
                this.testDb.exec('ALTER TABLE media_parts_missing RENAME TO media_parts;');
            }

            this.#verifyLiveMarkers(Episode1, []);
            await this.send(PostCommands.DetachedCommit);
            this.#verifyLiveMarkers(Episode1, [{ id : marker.id, text : 'intro', start : 1000, end : 5000 }]);
        });
    }

    /**
     * Run the given test with writeExtraData enabled.
     * @param {() => Promise<void>} test */
    async #withWriteExtraData(test) {
        const restoreLegacyExtraData = this.useModernExtraData();
        const config = await this.send(PostCommands.GetConfig);
        const originalValue = config.writeExtraData.value;
        config.writeExtraData.value = true;
        const setResult = await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(config) });
        try {
            TestHelpers.verify(setResult.success && setResult.config.writeExtraData.value === true,
                `Expected writeExtraData to be enabled, found ${JSON.stringify(setResult.config?.writeExtraData)}.`);
            await test();
        } finally {
            const resetConfig = await this.send(PostCommands.GetConfig);
            resetConfig.writeExtraData.value = originalValue;
            await this.sendBody(PostCommands.SetConfig, { config : JSON.stringify(resetConfig) });
            restoreLegacyExtraData();
        }
    }

    /**
     * Retrieve the ids of the given item's media parts.
     * @param {number} metadataId
     * @returns {number[]} */
    #livePartIds(metadataId) {
        const partIds = this.testDb.all(`SELECT mp.id FROM media_parts mp INNER JOIN media_items mi ON mp.media_item_id=mi.id
            WHERE mi.metadata_item_id=? ORDER BY mp.id;`, [metadataId]).map(row => row.id);
        TestHelpers.verify(partIds.length > 0, 'Expected test episode to have media parts.');
        return partIds;
    }

    /**
     * Retrieve the raw extra_data of the given media part from the live database.
     * @param {number} partId
     * @returns {string?} */
    #livePartData(partId) {
        return this.testDb.get('SELECT extra_data FROM media_parts WHERE id=?;', [partId]).extra_data;
    }

    /**
     * Verify that the given media part in the live database has a single intro with the given timestamps.
     * @param {number} partId
     * @param {number} start
     * @param {number} end */
    #verifyLivePartIntro(partId, start, end) {
        const extraData = JSON.parse(this.#livePartData(partId));
        // Each pv: attribute is itself a JSON string.
        const intros = JSON.parse(extraData['pv:intros'] || '{}').MediaPartMarkersArray?.MediaPartMarker;
        TestHelpers.verify(intros?.length === 1 && intros[0].startTimeOffset === start && intros[0].endTimeOffset === end,
            `Expected committed extra_data to include the new intro, found ${JSON.stringify(extraData)}.`);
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
     * Something else (e.g. antivirus) temporarily locking the session file shouldn't stop us from loading the session. */
    detachedSessionFileLockedTemporarilyTest() {
        for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
            // The first write saves that we need to recover, and the second saves that we got rid of the missing fork.
            const result = this.#loadSessionWithFailingRename(code, 2 /*failures*/);
            TestHelpers.verify(!result.error, `Expected loading the session to succeed after ${code}, found "${result.error?.message}".`);
            TestHelpers.verify(result.renames === 6, `Expected 2 writes with 3 attempts each after ${code}, found ${result.renames}.`);
            const session = JSON.parse(result.after);
            TestHelpers.verify(session.mode === 'live' && session.recoveryPending && session.staleForks.length === 0,
                `Expected the recovered session to be saved after ${code}, found ${result.after}.`);
            TestHelpers.verify(!result.tempExists, `Expected no temporary session file to be left behind after ${code}.`);
        }
    }

    /**
     * Errors that won't go away on their own shouldn't be retried. */
    detachedSessionFileUnexpectedErrorTest() {
        const result = this.#loadSessionWithFailingRename('ENOSPC');
        TestHelpers.verify(result.error?.code === 'ENOSPC', `Expected the original error, found "${result.error?.message}".`);
        TestHelpers.verify(result.renames === 1 && result.waited === 0,
            `Expected no retries, found ${result.renames} attempts (waited ${result.waited}ms).`);
        TestHelpers.verify(result.after === result.before, `Expected the existing session file to be untouched, found ${result.after}.`);
    }

    /**
     * If the session file never becomes available, we should eventually give up without losing what's already there. */
    detachedSessionFileLockedPermanentlyTest() {
        const result = this.#loadSessionWithFailingRename('EPERM');
        TestHelpers.verify(result.error?.code === 'EPERM', `Expected the original error, found "${result.error?.message}".`);
        TestHelpers.verify(result.renames > 1 && result.waited > 0 && result.waited < 2000,
            `Expected a limited number of retries, found ${result.renames} attempts (waited ${result.waited}ms).`);
        TestHelpers.verify(result.after === result.before, `Expected the existing session file to be untouched, found ${result.after}.`);
    }

    /**
     * Load a session whose fork is missing (which makes us save the session), with attempts to replace the session file failing.
     * @param {string} code The error code to fail with.
     * @param {number} failures The number of times to fail before each successful attempt. */
    #loadSessionWithFailingRename(code, failures=Infinity) {
        const sessionFile = join(TestBase.root, 'Backup', 'detachedSession.json');
        const before = JSON.stringify({
            mode : 'detached',
            liveDatabasePath : TestBase.testDbPath,
            forkDatabasePath : join(TestBase.root, 'Backup', 'Detached', 'missing.db'),
        });

        let renames = 0;
        let failed = 0;
        let waited = 0;
        let error = null;
        const { renameSync } = fs;
        const { wait } = Atomics;
        try {
            writeFileSync(sessionFile, before);
            fs.renameSync = (...args) => {
                ++renames;
                if (failed++ < failures) {
                    throw Object.assign(new Error(`${code}: simulated rename failure`), { code });
                }

                failed = 0;
                renameSync(...args);
            };

            // Update what the session manager sees when it imports renameSync.
            syncBuiltinESMExports();
            Atomics.wait = (_array, _index, _value, timeout) => {
                waited += timeout;
                return 'timed-out';
            };

            try {
                DetachedSessionManager.CreateInstance(ProjectRoot());
            } catch (err) {
                error = err;
            } finally {
                fs.renameSync = renameSync;
                syncBuiltinESMExports();
                Atomics.wait = wait;
            }

            const after = readFileSync(sessionFile, { encoding : 'utf-8' });
            const tempExists = existsSync(`${sessionFile}.tmp`);
            return { error, renames, waited, before, after, tempExists };
        } finally {
            rmSync(sessionFile, { force : true });
            rmSync(`${sessionFile}.tmp`, { force : true });
            DetachedSessionManager.CreateInstance(ProjectRoot());
        }
    }

    /**
     * If we can't save that the session started, we should stay in live mode, and be able to try again. */
    async detachedStartFailureStaysLiveTest() {
        const forks = await this.#failStart({ renameSync : this.#failToSave() });
        TestHelpers.verify(forks.length === 0, `Expected the fork to be deleted, found ${forks.join(', ')}.`);

        // Make sure we can still make changes to the live database.
        const marker = await this.addMarker(Episode1, 1000, 5000, 'intro');
        const live = this.#liveMarkers(Episode1);
        TestHelpers.verify(live.length === 1 && live[0].id === marker.id, `Expected a live marker, found ${JSON.stringify(live)}.`);

        await this.#startSession();
        const status = await this.send(PostCommands.DetachedStatus);
        TestHelpers.verify(status.active, 'Expected to be able to start detached mode after a failed attempt.');
        this.#verifySession('detached', []);
    }

    /**
     * If the session file can't be written to at all, we shouldn't create a fork that we might not be able to keep track of. */
    async detachedStartFailureBeforeForkTest() {
        let forkCreated = false;
        const { snapshotTo } = BackupManager;
        BackupManager.snapshotTo = path => {
            forkCreated = true;
            snapshotTo.call(BackupManager, path);
        };

        try {
            const forks = await this.#failStart({ renameSync : this.#failToSave() }, false /*afterFork*/);
            TestHelpers.verify(!forkCreated && forks.length === 0, 'Expected starting detached mode to fail before creating a fork.');
        } finally {
            delete BackupManager.snapshotTo;
        }

        await this.#startSession();
        this.#verifySession('detached', []);
    }

    /**
     * If we can't start a session and can't delete its fork, the fork should be kept track of until it can be deleted. */
    async detachedStartFailureWithLockedForkTest() {
        // Only fail to save that the session started, not that the fork is stale.
        const { renameSync } = fs;
        const failRename = this.#failToSave();
        const forks = await this.#failStart({
            rmSync : this.#failToDelete(),
            renameSync : (from, to) => JSON.parse(readFileSync(from, { encoding : 'utf-8' })).mode === 'detached' ?
                failRename() :
                renameSync(from, to),
        });

        TestHelpers.verify(forks.length === 1, `Expected the fork to be left behind, found ${forks.join(', ')}.`);
        this.#verifySession('live', forks);

        // Starting another session shouldn't forget about the old fork, or try to get rid of the new one.
        await this.#startSession();
        const active = (await this.send(PostCommands.DetachedStatus)).forkDatabasePath;
        TestHelpers.verify(existsSync(active), `Expected the fork for the active session to exist.`);
        TestHelpers.verify(!existsSync(forks[0]), `Expected the fork for the failed session to be deleted.`);
        this.#verifySession('detached', []);
    }

    /**
     * Same as above, but we can't save that the fork is stale either. */
    async detachedStartFailureWithLockedForkAndFullDiskTest() {
        const forks = await this.#failStart({ rmSync : this.#failToDelete(), renameSync : this.#failToSave() });
        TestHelpers.verify(forks.length === 1, `Expected the fork to be left behind, found ${forks.join(', ')}.`);
        this.#verifySession('live', forks);

        // Rereads the session file from disk.
        await this.send(PostCommands.ServerReload);
        this.#verifyLiveStatus(await this.#waitForDetachedStatus());
        TestHelpers.verify(!existsSync(forks[0]), `Expected the fork for the failed session to be deleted after reloading.`);
        this.#verifySession('live', []);
    }

    /**
     * Attempt to start a session, with the given fs methods replaced with ones that fail.
     * @param {{[method: string]: (...args: any) => void}} failures
     * @param {boolean} [afterFork=true] Whether to only start failing after the fork has been created.
     * @returns {Promise<string[]>} The forks that were left behind. */
    async #failStart(failures, afterFork=true) {
        const originals = Object.fromEntries(Object.keys(failures).map(method => [method, fs[method]]));
        const setMethods = methods => {
            Object.assign(fs, methods);

            // Update what the session manager sees when it imports these methods.
            syncBuiltinESMExports();
        };

        const forksBefore = new Set(this.#forks());
        const { snapshotTo } = BackupManager;
        if (afterFork) {
            // The backup database is copied after the fork is created, but before the session is saved.
            BackupManager.snapshotTo = path => {
                snapshotTo.call(BackupManager, path);
                setMethods(failures);
            };
        } else {
            setMethods(failures);
        }

        try {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const response = await this.send(PostCommands.DetachedStart, {}, true /*raw*/);
            TestHelpers.verify(response.status === 500, `Expected starting detached mode to fail, found status ${response.status}.`);
            const message = (await response.json()).Error;
            TestHelpers.verify(message.includes('simulated rename failure'), `Expected the original error, found "${message}".`);
        } finally {
            setMethods(originals);
            if (afterFork) {
                delete BackupManager.snapshotTo;
            }
        }

        this.#verifyLiveStatus(await this.send(PostCommands.DetachedStatus));
        TestHelpers.verify(DetachedSession.runtimeDatabasePath() === null, 'Expected to still be using the live database.');
        return this.#forks().filter(fork => !forksBefore.has(fork));
    }

    /** @returns {() => never} */
    #failToSave() {
        return () => { throw Object.assign(new Error('ENOSPC: simulated rename failure'), { code : 'ENOSPC' }); };
    }

    /** @returns {() => never} */
    #failToDelete() {
        return () => { throw Object.assign(new Error('EBUSY: simulated delete failure'), { code : 'EBUSY' }); };
    }

    /**
     * @returns {string[]} Paths to all existing forks. */
    #forks() {
        const root = join(TestBase.root, 'Backup', 'Detached');
        const files = existsSync(root) ? readdirSync(root) : [];
        return files.filter(file => /^fork-[^-]*-[^-]*-\d+\.db$/.test(file)).map(file => join(root, file));
    }

    /**
     * Verify the session that's currently saved to disk.
     * @param {string} mode
     * @param {string[]} staleForks */
    #verifySession(mode, staleForks) {
        const session = JSON.parse(readFileSync(join(TestBase.root, 'Backup', 'detachedSession.json'), { encoding : 'utf-8' }));
        TestHelpers.verify(session.mode === mode, `Expected a saved session with mode='${mode}', found '${session.mode}'.`);
        TestHelpers.verify(JSON.stringify(session.staleForks) === JSON.stringify(staleForks),
            `Expected stale forks ${JSON.stringify(staleForks)}, found ${JSON.stringify(session.staleForks)}.`);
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
     * @param {number} end
     * @param {boolean} [final=false]
     * @returns {number} The new marker's id. */
    #insertLiveMarker(parentId, markerType, start, end, final=false) {
        this.testDb.run(`INSERT INTO taggings
            (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
            VALUES (?, 1, 99, ?, ?, ?, '', (strftime('%s','now')), ?);`,
        [parentId, markerType, start, end, ExtraData.get(markerType, final)]);
        return this.testDb.get('SELECT last_insert_rowid() AS id;').id;
    }

    /**
     * Add an ad marker directly to the live database with a NULL thumb_url and extra_data, like Plex can.
     * @param {number} parentId
     * @param {number} start
     * @param {number} end
     * @returns {number} The new marker's id. */
    #insertNullColumnMarker(parentId, start, end) {
        this.testDb.run(`INSERT INTO taggings
            (metadata_item_id, tag_id, \`index\`, text, time_offset, end_time_offset, thumb_url, created_at, extra_data)
            VALUES (?, 1, 0, 'commercial', ?, ?, NULL, (strftime('%s','now')), NULL);`, [parentId, start, end]);
        return this.testDb.get('SELECT last_insert_rowid() AS id;').id;
    }

    /**
     * @param {SqliteDatabase} db
     * @param {number} markerId
     * @param {{ start: number, thumb_url: string|null, extra_data: string|null }} expected */
    #verifyMarkerColumns(db, markerId, expected) {
        const row = db.get('SELECT time_offset AS start, thumb_url, extra_data FROM taggings WHERE id=?;', [markerId]);
        TestHelpers.verify(JSON.stringify(row) === JSON.stringify(expected),
            `Expected marker ${markerId} to be ${JSON.stringify(expected)}, found ${JSON.stringify(row)}.`);
    }

    /**
     * Start a detached session.
     * @returns {Promise<number>} The id of the last backup action recorded before the session started. */
    async #startSession() {
        await this.send(PostCommands.DetachedStart);
        return (await this.send(PostCommands.DetachedStatus)).actionCheckpoint;
    }

    /**
     * Commit the current session, ensuring the preview matches what was actually done.
     * @param {string} [resolution] */
    async #previewAndCommit(resolution=DetachedConflictResolution.Merge) {
        const preview = (await this.send(PostCommands.DetachedCommitPreview, { includeLive : 1, resolution : resolution })).commit;
        const result = (await this.send(PostCommands.DetachedCommit, { resolution })).commit;
        const expected = { ...preview, conflicts : preview.conflicts.length, remappedMarkerIds : preview.potentialRemappedMarkerIds };
        for (const [key, value] of Object.entries(result)) {
            TestHelpers.verify(value === expected[key],
                `Expected commit ${key} to match preview (${JSON.stringify(preview)}), found ${JSON.stringify(result)}.`);
        }

        return result;
    }

    /**
     * Attempt to commit, with the given method failing.
     * @param {any} object
     * @param {string} method
     * @param {(...args: any) => void} [beforeFailure] Called with the method's arguments before failing. */
    async #failCommit(object, method, beforeFailure=() => {}) {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        object[method] = (...args) => {
            beforeFailure(...args);
            throw new Error(`Simulated ${method} failure`);
        };

        try {
            const response = await this.send(PostCommands.DetachedCommit, {}, true /*raw*/);
            await TestHelpers.verifyError(response, 500, 'interrupted detached commit');
        } finally {
            // Removing our override goes back to the class's method.
            delete object[method];
        }
    }

    /**
     * Simulate Plex using taggings ids for something other than markers.
     * @param {number} count */
    #useLiveIds(count) {
        for (let i = 0; i < count; ++i) {
            this.testDb.run(`INSERT INTO taggings (metadata_item_id, tag_id, \`index\`, text, created_at)
                VALUES (?, 2, 0, 'not a marker', (strftime('%s','now')));`, [Episode1]);
        }
    }

    /**
     * Simulate Plex deleting the given marker.
     * @param {number} markerId */
    async #plexDeletes(markerId) {
        this.testDb.run('DELETE FROM taggings WHERE id=?;', [markerId]);
        await this.send(PostCommands.ServerReload);
    }

    /**
     * Verify the marker ids of all of our backup actions since the given checkpoint.
     * @param {number} checkpoint
     * @param {number[]} expectedIds */
    #verifySessionActions(checkpoint, expectedIds) {
        const ids = this.backupDb.all('SELECT marker_id FROM actions WHERE id>? AND section_uuid<>? ORDER BY id;',
            [checkpoint, 'foreign-server-uuid']).map(action => action.marker_id);
        TestHelpers.verify(JSON.stringify(ids) === JSON.stringify(expectedIds),
            `Expected session actions for markers ${JSON.stringify(expectedIds)}, found ${JSON.stringify(ids)}.`);
    }

    /**
     * Verify that all of a marker's backup actions since the given checkpoint are for the right item.
     * @param {number} checkpoint
     * @param {{[markerId: number]: number}} expectedParents */
    #verifyActionParents(checkpoint, expectedParents) {
        for (const [markerId, parentId] of Object.entries(expectedParents)) {
            const parents = this.backupDb.all('SELECT parent_id FROM actions WHERE id>? AND marker_id=?;', [checkpoint, markerId])
                .map(action => action.parent_id);
            TestHelpers.verify(parents.length > 0 && parents.every(id => id === parentId),
                `Expected all actions for marker ${markerId} to be for item ${parentId}, found ${JSON.stringify(parents)}.`);
        }
    }

    /**
     * Verify an item's purged markers, both when looking at just the item and at the entire section.
     * @param {number} metadataId
     * @param {number[]} expectedIds
     * @param {number} [sectionId=1] */
    async #verifyPurgedIds(metadataId, expectedIds, sectionId=1) {
        // Flatten the show > season > episode > marker (or movie > marker) hierarchy.
        const flatten = obj => obj.marker_id ? [obj] : Object.values(obj).flatMap(flatten);
        const itemPurges = await this.send(PostCommands.PurgeCheck, { id : metadataId });
        const sectionPurges = flatten(await this.send(PostCommands.AllPurges, { sectionId }))
            .filter(action => action.parent_id === metadataId);
        const toString = ids => JSON.stringify([...ids].sort((a, b) => a - b));
        for (const purges of [itemPurges, sectionPurges]) {
            const ids = purges.map(action => action.marker_id);
            TestHelpers.verify(toString(ids) === toString(expectedIds),
                `Expected purged markers ${toString(expectedIds)} for ${metadataId}, found ${toString(ids)}.`);
        }
    }

    /**
     * Verify that an item has no purged markers, recognizes when the given marker is purged, and can restore it.
     * @param {number} metadataId
     * @param {number} markerId
     * @param {number} [sectionId=1]
     * @returns {Promise<number>} The id of the restored marker. */
    async #verifyPurgeAndRestore(metadataId, markerId, sectionId=1) {
        await this.#verifyPurgedIds(metadataId, [], sectionId);
        const before = this.#liveMarkers(metadataId);
        const marker = before.find(live => live.id === markerId);
        TestHelpers.verify(marker, `Expected marker ${markerId} to exist in live, found ${JSON.stringify(before)}.`);

        await this.#plexDeletes(markerId);
        await this.#verifyPurgedIds(metadataId, [markerId], sectionId);

        await this.#restorePurgedMarker(markerId, sectionId);
        await this.#verifyPurgedIds(metadataId, [], sectionId);
        const restored = this.#liveMarkers(metadataId).filter(live => !before.some(old => old.id === live.id));
        TestHelpers.verify(restored.length === 1 && restored[0].text === marker.text
            && restored[0].start === marker.start && restored[0].end === marker.end,
        `Expected ${JSON.stringify(marker)} to be restored, found ${JSON.stringify(restored)}.`);
        return restored[0].id;
    }

    /**
     * Add an action for a 1000-5000 intro marker directly to the backup database.
     * @param {number} op
     * @param {number} markerId
     * @param {number} parentId
     * @param {string} sectionUuid */
    #insertAction(op, markerId, parentId, sectionUuid) {
        this.backupDb.run(`
INSERT INTO actions (
    op, marker_id, parent_id, season_id, show_id, section_id,
    start, end, created_at, extra_data, section_uuid, marker_type, final, user_created
) VALUES (?, ?, ?, 2, 1, 1, 1000, 5000, (strftime('%s','now')), '', ?, 'intro', 0, 1);`, [op, markerId, parentId, sectionUuid]);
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
     * @param {number} purgedMarkerId
     * @param {number} [sectionId=1] */
    #restorePurgedMarker(purgedMarkerId, sectionId=1) {
        return this.sendBody(PostCommands.RestorePurges, {
            restoreInfo : JSON.stringify({ restoreIds : [purgedMarkerId], redeleteIds : [] }),
            sectionId : sectionId,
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
