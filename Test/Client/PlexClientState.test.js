import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Client/Script/ClientSettings.js', () => ({
    ClientSettings : {
        showExtendedMarkerInfo : () => false,
    },
}));

import { SectionType, ShowData } from '../../Shared/PlexTypes.js';
import { PlexClientStateManager } from '../../Client/Script/PlexClientState.js';
import { ServerCommands } from '../../Client/Script/Commands.js';

const Shows = [
    { id : 1, title : 'The Lord of the Rings' },
    { id : 2, title : 'Attack on Titan', original_title : 'Shingeki no Kyojin' },
    { id : 3, title : 'Lord Jim' },
];

/** @type {PlexClientStateManager} */
let state;

/** Run a search, returning the titles of the matching shows. */
const search = query => {
    state.search(query);
    return state.getUnfilteredSearchResults().map(show => show.title);
};

beforeEach(async () => {
    vi.spyOn(ServerCommands, 'getSection').mockResolvedValue(Shows.map(show => ({ ...new ShowData(show) })));
    state = new PlexClientStateManager();
    await state.setSection(1, SectionType.TV);
});

describe('PlexClientState token search', () => {
    it('matches non-adjacent words in the title or original title', () => {
        expect(search('lord rings')).toEqual(['The Lord of the Rings']);
        expect(search('shingeki kyojin')).toEqual(['Attack on Titan']);
    });

    // The results of each search should only depend on the query, not what was searched for previously.
    it.each([
        ['the second word is only partially typed', 'lord r', 'lord rings', 'The Lord of the Rings'],
        ['a later word does not exist', 'lord rings zzz', 'lord rings', 'The Lord of the Rings'],
        ['two existing words are never used together', 'rings jim', 'lord rings', 'The Lord of the Rings'],
        ['a word is missing from the original title', 'shingeki k', 'shingeki kyojin', 'Attack on Titan'],
    ])('does not affect later searches when %s', (_description, failedQuery, query, expected) => {
        expect(search(failedQuery)).toEqual([]);
        expect(search(query)).toEqual([expected]);
    });
});
