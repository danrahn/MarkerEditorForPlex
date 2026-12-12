import { afterEach, describe, expect, it, vi } from 'vitest';

import { BaseLog, ConsoleLog, ContextualLog } from '../../Shared/ConsoleLog.js';

describe('ConsoleLog', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('formattedText on a contextual log includes the prefix once', () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const log = ContextualLog.Create('FmtPrefixTest');
        const oldLevel = BaseLog.getLevel();
        BaseLog.setLevel(ConsoleLog.Level.Info);
        try {
            log.formattedText(ConsoleLog.Level.Info, 'Hello %s', 'World');
        } finally {
            BaseLog.setLevel(oldLevel);
        }

        expect(info).toHaveBeenCalledOnce();
        const text = info.mock.calls[0][0];
        expect(text.split('FmtPrefixTest').length).toBe(2);
        expect(text).toMatch(/FmtPrefixTest *- Hello %s$/);
        expect(info.mock.calls[0]).toContain('World');
    });

    it('uses a valid title color for light-theme warnings', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const oldDark = BaseLog.getDarkConsole();
        const oldTrace = BaseLog.getTrace();
        BaseLog.setDarkConsole(0);
        BaseLog.setTrace(0);
        try {
            BaseLog.warn('Light warning');
        } finally {
            BaseLog.setDarkConsole(oldDark);
            BaseLog.setTrace(oldTrace);
        }

        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0][2]).toBe('color: #E50');
    });
});
