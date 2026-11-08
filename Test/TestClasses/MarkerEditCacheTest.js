import MarkerEditCache from '../../Server/MarkerEditCache.js';
import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

/**
 * Unit tests for the in-memory MarkerTimestamps cache (exported as MarkerEditCache). Tests the user-created
 * and modified-at tracking that backs the marker friendly-date display.
 */
export default class MarkerEditCacheTest extends TestBase {
    constructor() {
        super();
        this.requiresServer = false;
        this.testMethods = [
            this.emptyCacheReturnsDefaults,
            this.addMarkerStoresUserCreatedFlag,
            this.updateMarkerSetsModifiedDate,
            this.updateMarkerPreservesUserCreated,
            this.updateMarkerOnUnknownIdCreatesEntry,
            this.deleteMarkerRemovesEntry,
            this.deleteUnknownMarkerReturnsFalse,
            this.clearWipesAllEntries,
            this.setCacheBulkLoadsEntries,
            this.updateInPlaceMutatesMarkerObjects,
            this.updateInPlaceRawUsesSnakeCaseFields,
            this.addMarkerOverwriteWarnsButReplaces,
        ];
    }

    className() { return 'MarkerEditCacheTest'; }

    testMethodSetup() {
        MarkerEditCache.clear();
    }

    testMethodTeardown() {
        MarkerEditCache.clear();
        return super.testMethodTeardown();
    }

    /**
     * Empty cache returns sensible defaults: getUserCreated=false, getModifiedAt=null. */
    emptyCacheReturnsDefaults() {
        TestHelpers.verify(MarkerEditCache.getUserCreated(1) === false,
            `Expected getUserCreated(1) on empty cache to be false.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(1) === null,
            `Expected getModifiedAt(1) on empty cache to be null.`);
    }

    /**
     * addMarker stores both flags and they're queryable. */
    addMarkerStoresUserCreatedFlag() {
        MarkerEditCache.addMarker(42, { userCreated : true, modifiedAt : null });
        TestHelpers.verify(MarkerEditCache.getUserCreated(42) === true,
            `Expected getUserCreated(42) to be true after addMarker.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(42) === null,
            `Expected getModifiedAt(42) to be null after addMarker with null modifiedAt.`);
    }

    /**
     * updateMarker sets the modifiedAt timestamp. */
    updateMarkerSetsModifiedDate() {
        MarkerEditCache.addMarker(7, { userCreated : true, modifiedAt : null });
        MarkerEditCache.updateMarker(7, 5000);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(7) === 5000,
            `Expected getModifiedAt(7) to be 5000 after updateMarker, found ${MarkerEditCache.getModifiedAt(7)}.`);
    }

    /**
     * updateMarker preserves the userCreated flag of the existing entry. */
    updateMarkerPreservesUserCreated() {
        MarkerEditCache.addMarker(8, { userCreated : true, modifiedAt : 1000 });
        MarkerEditCache.updateMarker(8, 2000);
        TestHelpers.verify(MarkerEditCache.getUserCreated(8) === true,
            `Expected userCreated=true to be preserved after updateMarker.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(8) === 2000,
            `Expected modifiedAt=2000 after update, found ${MarkerEditCache.getModifiedAt(8)}.`);
    }

    /**
     * updateMarker for an unknown id creates a new entry (with userCreated=false). */
    updateMarkerOnUnknownIdCreatesEntry() {
        MarkerEditCache.updateMarker(99, 3000);
        TestHelpers.verify(MarkerEditCache.getUserCreated(99) === false,
            `Expected updateMarker on unknown id to default userCreated=false.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(99) === 3000,
            `Expected modifiedAt=3000 after updateMarker on unknown id.`);
    }

    /**
     * deleteMarker removes the entry; getUserCreated returns false after. */
    deleteMarkerRemovesEntry() {
        MarkerEditCache.addMarker(10, { userCreated : true, modifiedAt : 500 });
        const deleted = MarkerEditCache.deleteMarker(10);
        TestHelpers.verify(deleted === true, `Expected deleteMarker(10) to return true.`);
        TestHelpers.verify(MarkerEditCache.getUserCreated(10) === false,
            `Expected getUserCreated(10) to be false after delete.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(10) === null,
            `Expected getModifiedAt(10) to be null after delete.`);
    }

    /**
     * deleteMarker for an unknown id returns false without throwing. */
    deleteUnknownMarkerReturnsFalse() {
        const result = MarkerEditCache.deleteMarker(12345);
        TestHelpers.verify(result === false,
            `Expected deleteMarker on unknown id to return false, found ${result}.`);
    }

    /**
     * clear() removes everything. */
    clearWipesAllEntries() {
        MarkerEditCache.addMarker(1, { userCreated : true, modifiedAt : 100 });
        MarkerEditCache.addMarker(2, { userCreated : false, modifiedAt : 200 });
        MarkerEditCache.clear();
        TestHelpers.verify(MarkerEditCache.getUserCreated(1) === false,
            `Expected entry 1 to be gone after clear.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(2) === null,
            `Expected entry 2 to be gone after clear.`);
    }

    /**
     * setCache bulk-loads entries from an object map. */
    setCacheBulkLoadsEntries() {
        MarkerEditCache.setCache({
            5 : { userCreated : true, modifiedAt : null },
            6 : { userCreated : false, modifiedAt : 1234 },
            7 : { userCreated : true, modifiedAt : 5678 }, // String key coerces.
        });
        TestHelpers.verify(MarkerEditCache.getUserCreated(5) === true,
            `Expected entry 5 to be loaded as userCreated=true.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(6) === 1234,
            `Expected entry 6 to have modifiedAt=1234.`);
        TestHelpers.verify(MarkerEditCache.getUserCreated(7) === true,
            `Expected string-keyed entry 7 to be addressable as number.`);
    }

    /**
     * updateInPlace mutates an array of MarkerData-like objects with createdByUser/modifiedDate. */
    updateInPlaceMutatesMarkerObjects() {
        MarkerEditCache.addMarker(1, { userCreated : true, modifiedAt : 4242 });

        const marker = { id : 1, createdByUser : null, modifiedDate : null };
        MarkerEditCache.updateInPlace(marker);
        TestHelpers.verify(marker.createdByUser === true,
            `Expected updateInPlace to set createdByUser=true on marker, found ${marker.createdByUser}.`);
        TestHelpers.verify(marker.modifiedDate === 4242,
            `Expected updateInPlace to set modifiedDate=4242, found ${marker.modifiedDate}.`);

        // Also works on arrays.
        const markers = [{ id : 1 }, { id : 999 /*unknown*/ }];
        MarkerEditCache.updateInPlace(markers);
        TestHelpers.verify(markers[0].createdByUser === true && markers[0].modifiedDate === 4242,
            `Expected updateInPlace[0] to reflect cache.`);
        TestHelpers.verify(markers[1].createdByUser === false && markers[1].modifiedDate === null,
            `Expected updateInPlace[1] to reflect defaults for unknown id.`);
    }

    /**
     * updateInPlaceRaw uses snake_case fields (user_created/modified_date). */
    updateInPlaceRawUsesSnakeCaseFields() {
        MarkerEditCache.addMarker(2, { userCreated : false, modifiedAt : 9000 });

        const raw = { id : 2, user_created : null, modified_date : null };
        MarkerEditCache.updateInPlaceRaw(raw);
        TestHelpers.verify(raw.user_created === false,
            `Expected raw.user_created=false, found ${raw.user_created}.`);
        TestHelpers.verify(raw.modified_date === 9000,
            `Expected raw.modified_date=9000, found ${raw.modified_date}.`);
    }

    /**
     * addMarker called twice for the same id replaces the entry (logs a warning, but doesn't throw). */
    addMarkerOverwriteWarnsButReplaces() {
        MarkerEditCache.addMarker(3, { userCreated : true, modifiedAt : 100 });
        MarkerEditCache.addMarker(3, { userCreated : false, modifiedAt : 200 });
        TestHelpers.verify(MarkerEditCache.getUserCreated(3) === false,
            `Expected second addMarker to overwrite userCreated, found ${MarkerEditCache.getUserCreated(3)}.`);
        TestHelpers.verify(MarkerEditCache.getModifiedAt(3) === 200,
            `Expected second addMarker to overwrite modifiedAt, found ${MarkerEditCache.getModifiedAt(3)}.`);
    }
}
