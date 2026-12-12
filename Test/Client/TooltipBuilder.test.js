import { describe, expect, it } from 'vitest';

import { $b } from '../../Client/Script/HtmlHelpers.js';
import TooltipBuilder from '../../Client/Script/TooltipBuilder.js';

describe('TooltipBuilder', () => {
    it('separates lines with breaks', () => {
        const tt = new TooltipBuilder('First', 'Second');
        expect(tt.get().innerHTML).toBe('First<br>Second');
    });

    it('setRaw replaces content without inserting line breaks', () => {
        const tt = new TooltipBuilder('Old content');
        tt.setRaw('Label: ', $b('bold'), ' more text');
        expect(tt.get().innerHTML).toBe('Label: <b>bold</b> more text');
    });

    it('setRaw after get returns the new content', () => {
        const tt = new TooltipBuilder('Old content');
        tt.get();
        tt.setRaw('New ', 'content');
        expect(tt.get().textContent).toBe('New content');
    });

    it('addRaw after get includes the new content', () => {
        const tt = new TooltipBuilder();
        tt.addRaw('Hello');
        const first = tt.get();
        tt.addRaw(' world');
        const second = tt.get();
        expect(second.textContent).toBe('Hello world');

        // The previously retrieved tooltip keeps its own content.
        expect(first.textContent).toBe('Hello');
    });
});
