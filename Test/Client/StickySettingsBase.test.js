import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StickySettingsType } from '../../Client/Script/StickySettings/StickySettingsTypes.js';

let StickySettingsBase;

function storageKey(key) {
    return `markerEditor_sticky_${key}`;
}

function setStickiness(type) {
    StickySettingsBase.onStickyTypeChange({ detail : type });
}

function buildStickySettingsClass() {
    return class TestStickySettings extends StickySettingsBase {
        #protected = {};

        constructor(key) {
            const protectedFields = {};
            super(key, protectedFields);
            this.#protected = protectedFields;
        }

        defaultData() {
            return {
                enabled : true,
                count : 2,
            };
        }

        validateStorageKey(key, value) {
            return key !== 'count' || value > 0;
        }

        get enabled() { return this.#protected.get('enabled'); }
        set enabled(value) { this.#protected.set('enabled', value); }

        get count() { return this.#protected.get('count'); }
        set count(value) { this.#protected.set('count', value); }
    };
}

describe('StickySettingsBase', () => {
    beforeEach(async () => {
        vi.resetModules();
        ({ StickySettingsBase } = await import('../../Client/Script/StickySettings/StickySettingsBase.js'));
        setStickiness(StickySettingsType.None);
    });

    it('repairs invalid localStorage data when settings are always sticky', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'repairStickySettings';
        localStorage.setItem(storageKey(key), JSON.stringify({
            enabled : 'wrong',
            count : 0,
        }));

        setStickiness(StickySettingsType.Always);
        const settings = new TestStickySettings(key);

        expect(settings.enabled).toBe(true);
        expect(settings.count).toBe(2);
        expect(JSON.parse(localStorage.getItem(storageKey(key)))).toEqual({
            enabled : true,
            count : 2,
        });
    });

    it('persists values for the current session without touching localStorage', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'sessionStickySettings';

        setStickiness(StickySettingsType.Session);
        const first = new TestStickySettings(key);
        first.enabled = false;
        first.count = 5;

        const second = new TestStickySettings(key);
        expect(second.enabled).toBe(false);
        expect(second.count).toBe(5);
        expect(localStorage.getItem(storageKey(key))).toBeNull();
    });

    it('copies current session values to localStorage when switching to always sticky', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'persistStickySettings';

        setStickiness(StickySettingsType.Session);
        const settings = new TestStickySettings(key);
        settings.count = 8;

        setStickiness(StickySettingsType.Always);

        expect(JSON.parse(localStorage.getItem(storageKey(key)))).toEqual({
            enabled : true,
            count : 8,
        });
    });

    it('resets current values and clears localStorage when switching to non-sticky mode', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'resetStickySettings';

        setStickiness(StickySettingsType.Always);
        const settings = new TestStickySettings(key);
        settings.enabled = false;
        settings.count = 9;

        expect(JSON.parse(localStorage.getItem(storageKey(key)))).toEqual({
            enabled : false,
            count : 9,
        });

        setStickiness(StickySettingsType.None);

        expect(settings.enabled).toBe(true);
        expect(settings.count).toBe(2);
        expect(localStorage.getItem(storageKey(key))).toBeNull();
    });

    it('merges partial localStorage data with defaults for missing keys', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'partialDataSettings';

        // Stored data only has 'enabled' - 'count' should fall back to default.
        localStorage.setItem(storageKey(key), JSON.stringify({ enabled : false }));

        setStickiness(StickySettingsType.Always);
        const settings = new TestStickySettings(key);

        expect(settings.enabled).toBe(false);
        expect(settings.count).toBe(2); // Default value.
    });

    it('handles malformed JSON in localStorage by falling back to defaults', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'malformedJsonSettings';

        localStorage.setItem(storageKey(key), 'not-json-{');

        setStickiness(StickySettingsType.Always);
        const settings = new TestStickySettings(key);

        expect(settings.enabled).toBe(true);
        expect(settings.count).toBe(2);
    });

    it('updates localStorage in place when setting values in Always-sticky mode', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'updateInPlaceSettings';

        setStickiness(StickySettingsType.Always);
        const settings = new TestStickySettings(key);
        settings.enabled = false;
        expect(JSON.parse(localStorage.getItem(storageKey(key))).enabled).toBe(false);

        settings.enabled = true;
        expect(JSON.parse(localStorage.getItem(storageKey(key))).enabled).toBe(true);
    });

    it('two instances of the same key share session state', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'sharedSessionState';

        setStickiness(StickySettingsType.Session);
        const a = new TestStickySettings(key);
        a.count = 11;

        const b = new TestStickySettings(key);
        // 'b' should see 'a's session value.
        expect(b.count).toBe(11);
    });

    it('rejects invalid values via validateStorageKey, keeping defaults', () => {
        const TestStickySettings = buildStickySettingsClass();
        const key = 'invalidValueSettings';

        // count=0 fails our test class's validation rule (value > 0).
        localStorage.setItem(storageKey(key), JSON.stringify({ enabled : true, count : 0 }));

        setStickiness(StickySettingsType.Always);
        const settings = new TestStickySettings(key);

        // 'count' falls back to default because the stored value failed validation.
        expect(settings.count).toBe(2);
    });
});
