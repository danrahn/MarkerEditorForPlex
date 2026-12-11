import { join } from 'path';
import { readdirSync } from 'fs';
import { request } from 'http';

import { ProjectRoot } from '../../Server/Config/MarkerEditorConfig.js';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';

class ImageTest extends TestBase {
    constructor() {
        super();
        this.testMethods = [
            this.test200OnAllSVGs,
            this.testMissingSVG,
            this.testSVGPathTraversalRejected,
            this.testStaticFilePathTraversalRejected,
            this.testStaticFilesAvailable,
        ];
    }

    // Hacky, but there are some SVGs that don't have a currentColor, so we don't expect to see it in the text.
    static #colorExceptions = new Set(['favicon.svg', 'noise.svg', 'badthumb.svg']);

    className() { return 'ImageTest'; }

    /**
     * Ensure all SVG icons in the SVG directory are returned successfully. */
    async test200OnAllSVGs() {
        const files = readdirSync(join(ProjectRoot(), 'SVG'));
        for (const file of files) {
            // Shouldn't happen, but maybe non-SVGs snuck in here
            if (!file.toLowerCase().endsWith('.svg')) {
                continue;
            }

            const endpoint = `i/${file}`;
            const result = await this.get(endpoint);
            await this.#ensureValidSVG(endpoint, result);
        }
    }

    /**
     * Ensure we return a failing status code if a non-existent icon is asked for. */
    async testMissingSVG() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
        const endpoint = `i/_BADIMAGE.svg`;
        const result = await this.get(endpoint);
        TestHelpers.verify(result.status === 404, `Expected request for "${endpoint}" to return 404, found ${result.status}`);
    }

    /**
     * Icon names must not be able to escape the SVG directory. Backslashes are path separators on Windows,
     * and aren't normalized by the server, so send the raw path (fetch would convert them to forward slashes). */
    async testSVGPathTraversalRejected() {
        for (const icon of ['..\\package.json', '..\\..\\package.json', '..\\..\\Client\\Script\\index.js', '..%5C..%5Cpackage.json']) {
            using _expectFailure = new ExpectLog(ConsoleLog.Level.Error);
            const status = await this.#getRawStatus(`/i/${icon}`);
            TestHelpers.verify(status === 400, `Expected request for icon "${icon}" to return 400, found ${status}`);
        }
    }

    /**
     * Static file requests must not be able to escape the Client/Shared/SVG directories. Like SVGs, send
     * the raw path, since fetch would normalize it before it gets to the server. */
    async testStaticFilePathTraversalRejected() {
        const paths = [
            '/client///../package.json',
            '/Client///../Server/GETHandler.js',
            '/shared///../package.json',
            '/svg///../package.json',
            '//client///../package.json',
            '/client//\\../package.json',
            '/client/\\/..\\package.json',
            '/client/\\\\..\\package.json',
            '/client///../../package.json',
            '/client///%2e%2e/package.json',
            '/client/..%2fpackage.json',
            '/client///../package.json?/../../Client/Script/index.js',
            '/dist///../package.json',
            '/../package.json',
            '/client-other/../package.json',
        ];

        const allowed = [];
        for (const path of paths) {
            const status = await this.#getRawStatus(path);
            if (status !== 404) {
                allowed.push(`${path} (${status})`);
            }
        }

        TestHelpers.verify(allowed.length === 0, `Expected all requests to return 404, but these did not: ${allowed.join(', ')}`);
    }

    /**
     * Files inside the Client/Shared/SVG directories (and the main page) should still be available. */
    async testStaticFilesAvailable() {
        const paths = [
            '/',
            '/index.html',
            '/Client/Script/index.js',
            '/Client/Style/style.css',
            '/Shared/MarkerType.js',
            '/SVG/favicon.svg',
        ];
        for (const path of paths) {
            const status = await this.#getRawStatus(path);
            TestHelpers.verify(status === 200, `Expected request for "${path}" to return 200, found ${status}`);
        }
    }

    /**
     * Send a GET request without normalizing the path, returning the status code of the response.
     * @param {string} path
     * @returns {Promise<number>} */
    #getRawStatus(path) {
        return new Promise((resolve, reject) => {
            request({ host : 'localhost', port : 3233, path : path }, res => {
                res.resume();
                resolve(res.statusCode);
            }).on('error', reject).end();
        });
    }

    /**
     * Helper that verifies the given image has the right content type, * and the right content.
     * @param {string} endpoint
     * @param {Response} response */
    async #ensureValidSVG(endpoint, response) {
        TestHelpers.verify(response.status === 200, `Expected 200 when retrieving ${endpoint}, got ${response.status}.`);
        TestHelpers.verifyHeader(response.headers, 'Content-Type', 'img/svg+xml', endpoint);

        if (ImageTest.#colorExceptions.has(endpoint.substring(endpoint.lastIndexOf('/') + 1).toLowerCase())) {
            return;
        }

        const text = await response.text();

        // Should immediately start with "<svg", since these icons are intended to be directly interpreted as an inline SVG icon.
        TestHelpers.verify(text.toLowerCase().startsWith('<svg'));
        TestHelpers.verify(text.trim().toLowerCase().endsWith('/svg>'));
        TestHelpers.verify(text.indexOf('currentColor') !== 1, `Expected theme-able icon to have "currentColor"`);

        // Guard against legacy FILL_COLOR
        TestHelpers.verify(text.indexOf('FILL_COLOR') === -1,
            `SVG icons should no longer use FILL_COLOR for dynamic coloring, but "currentColor" + css variables.`);
    }
}

export default ImageTest;
