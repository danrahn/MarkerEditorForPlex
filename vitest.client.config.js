import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url));
const fromRoot = relativePath => resolve(root, relativePath);
const sharedRoot = fromRoot('Shared').replace(/\\/g, '/');

const aliases = [
    ['MarkerTable', 'Client/Script/MarkerTable/index.js'],
    ['ResultRow', 'Client/Script/ResultRow/index.js'],
    ['StickySettings', 'Client/Script/StickySettings/index.js'],
    ['ServerSettingsDialog', 'Client/Script/ServerSettingsDialog/index.js'],
].map(([aliasName, replacement]) => ({ find : aliasName, replacement : fromRoot(replacement) }));

export default defineConfig({
    resolve : {
        alias : [
            ...aliases,
            { find : /^\/Shared\/(?<path>.*)$/, replacement : `${sharedRoot}/$<path>` },
        ],
    },
    test : {
        environment : 'jsdom',
        environmentOptions : {
            jsdom : {
                url : 'http://localhost/',
            },
        },
        include : ['Test/Client/**/*.test.js'],
        setupFiles : ['Test/Client/vitest.setup.js'],
    },
});
