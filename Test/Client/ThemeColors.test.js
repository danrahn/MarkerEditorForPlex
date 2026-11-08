import { afterEach, describe, expect, it, vi } from 'vitest';

import { Theme, ThemeColors } from '../../Client/Script/ThemeColors.js';

describe('ThemeColors', () => {
    afterEach(() => {
        Theme.setDarkTheme(false);
    });

    it('returns the expected colors for both light and dark themes', () => {
        Theme.setDarkTheme(false);
        expect(Theme.get(ThemeColors.Primary)).toBe('212121');
        expect(Theme.get(ThemeColors.Green)).toBe('292');
        expect(Theme.get(ThemeColors.Red)).toBe('A22');
        expect(Theme.get(ThemeColors.Orange)).toBe('A22');

        Theme.setDarkTheme(true);
        expect(Theme.get(ThemeColors.Primary)).toBe('c1c1c1');
        expect(Theme.get(ThemeColors.Green)).toBe('4C4');
        expect(Theme.get(ThemeColors.Red)).toBe('C44');
        expect(Theme.get(ThemeColors.Orange)).toBe('C94');
    });

    it('formats both six-digit and three-digit colors with the provided opacity', () => {
        Theme.setDarkTheme(false);
        expect(Theme.getHex(ThemeColors.Primary)).toBe('#212121FF');
        expect(Theme.getHex(ThemeColors.Primary, 'A')).toBe('#212121AA');

        Theme.setDarkTheme(true);
        expect(Theme.getHex(ThemeColors.Green, 'A')).toBe('#4C4A');
        expect(Theme.getHex(ThemeColors.Red, 'B')).toBe('#C44B');
    });

    it('falls back to opaque output when opacity is invalid', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        Theme.setDarkTheme(false);

        expect(Theme.getHex(ThemeColors.Primary, 'GG')).toBe('#212121FF');
        expect(warn).toHaveBeenCalled();
    });
});

