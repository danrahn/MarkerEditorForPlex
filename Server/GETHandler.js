import { contentType, lookup } from 'mime-types';
import { join, relative, sep } from 'path';
import { readFile } from 'fs';

/** @typedef {!import('express').Request} ExpressRequest */
/** @typedef {!import('express').Response} ExpressResponse */

import { ContextualLog } from '../Shared/ConsoleLog.js';

import { AssetRoot, Config } from './Config/MarkerEditorConfig.js';
import { GetServerState, ServerState } from './ServerState.js';
import { isBinary, sendCompressedData } from './ServerHelpers.js';
import { ThumbnailNotGeneratedError, Thumbnails } from './ThumbnailManager.js';
import { DatabaseImportExport } from './ImportExport.js';
import ServerError from './ServerError.js';
import { User } from './Authentication/Authentication.js';


const Log = ContextualLog.Create('GETHandler');

/** The cache duration for cache-bustable files (1 year - hash ensures it will never change) */
const StaticCacheAge = 86400 * 365;

/**
 * The cache duration for preview thumbnails.
 * Only 5 minutes on the off-chance that the underlying file/BIF file changes. */
const ThumbCacheAge = 300;

class GETHandler {

    /**
     * Build the canonical static file path for a request.
     * @param {string} url
     * @param {boolean} cacheable */
    static #staticReadPath(url, cacheable) {
        const relativeUrl = url.replace(/^\/+/, '');
        if (cacheable && !relativeUrl.toLowerCase().startsWith('dist/')) {
            return join(AssetRoot(), 'dist', relativeUrl);
        }

        return join(AssetRoot(), relativeUrl);
    }

    /**
     * Regex that defines valid paths, which are currently index.html, or anything inside
     * the client, shared, or svg folder, as long as it doesn't contain '/..' or '\..'
     * somewhere in the path. For built packages, also allow index.[guid].(html|js)*/
    /* eslint-disable prefer-named-capture-group */
    static #whitelistRegex = /^\/(dist\/)?((index|login)\.([a-f0-9]+\.)?(html|js)|(client|shared|svg)\/[^.]{2}((?![\\/]\.\.).)*)$/i;

    /**
     * Regex that defines allowed GET requests when the user is not signed in.
     * Only allow access to static resources. */
    static #noAuthRegex = /^(\/|.*\.(css|html|js|svg))$/i;
    /* eslint-enable prefer-named-capture-group */

    /**
     * Returns whether the given static file can be requested. In addition to the raw url, check where the path
     * actually ends up, since the url might contain extra slashes that hide a '..' from the whitelist.
     * @param {string} url
     * @param {string} readPath The canonical path that will be read for the given url. */
    static #isWhitelisted(url, readPath) {
        const resolvedUrl = '/' + relative(AssetRoot(), readPath).split(sep).join('/');
        return GETHandler.#whitelistRegex.test(url) && GETHandler.#whitelistRegex.test(resolvedUrl);
    }

    /**
     * The base URL always ends with a slash. If we get a request for the base URL without it, relative paths
     * in the page would resolve against the wrong directory, so redirect instead of treating it as an unknown file.
     * @param {string} url
     * @param {ExpressResponse} res
     * @returns {boolean} Whether the request was redirected. */
    static #redirectToBaseUrl(url, res) {
        if (Config.baseUrl() === '/' || url.split('?')[0] + '/' !== Config.baseUrl()) {
            return false;
        }

        res.redirect(Config.baseUrl());
        return true;
    }

    /**
     * Handle the given GET request.
     * @param {ExpressRequest} req
     * @param {ExpressResponse} res */
    static handleRequest(req, res) {
        let url = req.url;

        if (GETHandler.#redirectToBaseUrl(url, res)) {
            return;
        }

        // Even if a baseUrl is set, also parse baseless requests.
        const usingBase = url.startsWith(Config.baseUrl());
        const baseUrl = usingBase ? Config.baseUrl() : '/';

        if (usingBase) {
            url = '/' + url.substring(baseUrl.length);
        }

        // GET requests should always have a URL
        if (!url) {
            res.writeHead(400).end(`Invalid request - no URL found`);
            return;
        }

        if (!GETHandler.#requestAllowed(url, req, res)) {
            return; // #requestAllowed handles writing the response.
        }

        let urlStripped = url.split('?')[0];
        if (urlStripped === '/') {
            urlStripped = '/index.html';
        }

        const urlLower = urlStripped.toLowerCase();
        if (urlLower === '/index.html') {
            if (Config.useAuth() && !User.signedIn(req)) {
                res.redirect(`${baseUrl}login.html`);
                return;
            }

            GETHandler.serveWithBaseUrl(isBinary() ? '/dist/index.html' : urlStripped, baseUrl, res);
            return;
        }

        if (urlLower === '/login.html') {
            if (!Config.useAuth() || User.signedIn(req)) {
                res.redirect(baseUrl);
                return;
            }

            url = isBinary() ? '/dist/login.html' : '/Client/login.html';
            GETHandler.serveWithBaseUrl(url, baseUrl, res);
            return;
        }

        // Only production files use cache-busing techniques, so don't
        // set a cache-age if we're using raw dev files. Make an exception
        // for production HTML though, as they do not use cache-busting.
        const cacheable = isBinary();

        switch (url.substring(0, 3)) {
            case '/i/':
                return ImageHandler.GetSvgIcon(url, res, cacheable);
            case '/t/':
                return ImageHandler.GetThumbnail(url, res);
            default:
                break;
        }

        if (url.startsWith('/export/')) {
            return DatabaseImportExport.exportDatabase(res, parseInt(url.substring('/export/'.length)));
        }

        const mimetype = contentType(lookup(urlStripped));
        if (!mimetype) {
            res.writeHead(404).end(`Bad MIME type: ${urlStripped}`);
            return;
        }

        const readPath = GETHandler.#staticReadPath(url, cacheable);
        if (!GETHandler.#isWhitelisted(url, readPath)) {
            Log.warn(url, `Attempting to access url that is not whitelisted`);
            res.writeHead(404).end('Not Found');
            return;
        }

        readFile(readPath, (err, contents) => {
            if (err) {
                Log.warn(`Unable to serve ${url}: ${err.message}`);
                res.writeHead(404).end(`Not Found: ${err.message}`);
                return;
            }

            sendCompressedData(res, 200, contents, mimetype, cacheable ? StaticCacheAge : 0);
        });
    }

    /**
     * Determines whether the given request is allowed. There are special cases for users
     * who aren't signed in, and when the user hasn't gone through the first-time setup yet.
     * @param {string} url The requested URL (with baseUrl stripped if present)
     * @param {ExpressRequest} req
     * @param {ExpressResponse} res */
    static #requestAllowed(url, req, res) {
        // Not static resources, regardless of any file extension at the end of the URL.
        const isDataRequest = url.startsWith('/t/') || url.startsWith('/export/');

        if (Config.useAuth() && !req.session.authenticated) {
            if (isDataRequest || !this.#noAuthRegex.test(url.split('?')[0])) {
                res.writeHead(401).end(`Cannot access resource without authorization: "${url}"`);
                return false;
            }
        }

        // Most GET requests are allowed in first run, except for thumbnails and export
        if (GetServerState() === ServerState.RunningWithoutConfig && isDataRequest) {
            res.writeHead(503).end(`Disallowed request during First Run experience: "${url}"`);
            return false;
        }

        return true;
    }

    /**
     * Serve an HTTP file that has [[BASE_URL]] indicators that should be
     * replaced with the user-defined base url.
     * @param {string} url The URL to retrieve
     * @param {string} baseUrl The base URL to replace the placeholder with.
     * @param {ExpressResponse} res */
    static serveWithBaseUrl(url, baseUrl, res) {
        const mimetype = contentType(lookup(url));
        readFile(join(AssetRoot(), url), (err, contents) => {
            if (err) {
                Log.warn(`Unable to serve ${url}: ${err.message}`);
                res.writeHead(404).end(`Not Found: ${err.message}`);
                return;
            }

            const html = contents.toString('utf-8').replaceAll('[[BASE_URL]]', baseUrl);
            sendCompressedData(res, 200, html, mimetype, 0 /*cacheAge*/);
        });
    }
}

/**
 * Handles retrieving SVG icons and preview thumbnails
 */
class ImageHandler {

    /**
     * Retrieve an SVG icon requests with the given color.
     * @param {string} url The svg url of the form /i/[hex color]/[icon].svg
     * @param {ExpressResponse} res
     * @param {boolean} cacheable Whether this request should be cached (i.e. whether we're
     *                            retrieving a cache-bustable SVG from a production binary) */
    static GetSvgIcon(url, res, cacheable=false) {
        const badRequest = (msg, code=400) => {
            Log.error(msg, `[${url}] Unable to retrieve icon`);
            res.writeHead(code).end(msg);
        };

        const parts = url.split('/');
        if (parts.length !== 3) {
            return badRequest('Invalid icon request format');
        }

        const headers = {
            'Content-Type' : contentType('image/svg+xml'),
            'x-content-type-options' : 'nosniff'
        };

        if (cacheable) {
            headers['Cache-Control'] = `max-age=${StaticCacheAge}, immutable`;
        }

        // Only allow plain icon names (with an optional cache-busting hash). This is especially important
        // on Windows, where a backslash is a path separator and would otherwise allow path traversal.
        const icon = parts[2];
        if (!/^[a-z0-9_-]+(?:\.[a-f0-9]+)?\.svg$/i.test(icon)) {
            return badRequest('Invalid icon name');
        }

        const iconReadPath = cacheable ?
            join(AssetRoot(), 'dist', 'SVG', icon) :
            join(AssetRoot(), 'SVG', icon);

        readFile(iconReadPath, { encoding : 'utf-8' }, (err, contents) => {
            if (err) {
                return badRequest(err.message, err.code && err.code === 'ENOENT' ? 404 : 500);
            }

            res.writeHead(200, headers).end(Buffer.from(contents, 'utf-8'));
        });
    }

    /**
     * Retrieve a thumbnail for the episode and timestamp denoted by the url, /t/metadataId/timestampInSeconds.
     * @param {string} url Thumbnail url
     * @param {ExpressResponse} res */
    static async GetThumbnail(url, res) {
        const badRequest = (msg, errorCode=400) => {
            Log.error(msg, `Unable to retrieve thumbnail`);
            res.writeHead(errorCode).end(msg);
        };

        if (!Config.useThumbnails()) {
            return badRequest('Preview thumbnails are not enabled');
        }

        if (GetServerState() === ServerState.Suspended) {
            return badRequest(`Server is suspended, can't retrieve thumbnail.`);
        }

        const split = url.split('/');
        if (split.length !== 4) {
            return badRequest(`Malformed thumbnail URL: ${url}`);
        }

        const metadataId = parseInt(split[2]);
        const timestamp = parseInt(split[3]);
        if (isNaN(metadataId) || isNaN(timestamp)) {
            return badRequest(`Non-integer id/timestamp provided`);
        }

        if (metadataId === -1) {
            // This is an expected fallback case when we initially fail to grab a thumbnail.
            // The 'timestamp' is actually the height of the SVG we want to generate that has
            // a generic 'Error' text in the middle of it.
            const badThumbPath = isBinary() ?
                join(AssetRoot(), 'dist', 'SVG', 'badThumb.svg') :
                join(AssetRoot(), 'SVG', 'badThumb.svg');
            readFile(badThumbPath, { encoding : 'utf-8' }, (err, contents) => {
                if (err) {
                    return badRequest(err.message, err.code && err.code === 'ENOENT' ? 404 : 500);
                }

                // Raw file has IMAGE_HEIGHT to be replaced with our desired height, as
                // width is constant, so height will depend on the aspect ratio.
                contents = contents.replace(/IMAGE_HEIGHT/g, `${timestamp}`);
                res.writeHead(200, {
                    'Content-Type' : contentType('image/svg+xml'),
                    'x-content-type-options' : 'nosniff',
                    'Cache-Control' : `max-age=${ThumbCacheAge}`
                }).end(Buffer.from(contents, 'utf-8'));
            });


            return;
        }

        try {
            const data = await Thumbnails.getThumbnail(metadataId, timestamp);
            res.writeHead(200, {
                'Content-Type' : 'image/jpeg',
                'Content-Length' : data.length,
                'x-content-type-options' : 'nosniff'
            }).end(data);
        } catch (err) {
            if (err instanceof ThumbnailNotGeneratedError) {
                Log.warn(err.message); // This error is expected in some cases, so just warn.
            } else {
                Log.error(err, 'Failed to retrieve thumbnail');
            }

            res.writeHead(err instanceof ServerError ? err.code : 500).end('Failed to retrieve thumbnail.');
        }
    }
}

export default GETHandler;
