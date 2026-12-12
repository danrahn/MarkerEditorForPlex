import { createServer } from 'http';
import { execFileSync } from 'child_process';

/** @typedef {!import('http').Server} Server */

// In packaged binaries, process.pkg is set. Keep the built.cjs check for compatibility.
const looksLikeBinary = !!process.pkg || process.argv[1]?.includes('built.cjs');

/**
 * Returns whether this application is running as a binary. Returns false if running from source. */
export function isBinary() {
    return looksLikeBinary;
}

/**
 * Verifies that we can find ffmpeg in our path */
export function testFfmpeg() {
    try {
        execFileSync('ffmpeg', ['-version']);
        return true;
    } catch (_err) {
        return false;
    }
}

/**
 * The most recently queued host/port test. Tests are chained onto this so that only one
 * test binds to ports at a time, as overlapping tests of the same port would conflict.
 * @type {Promise<unknown>} */
let lastHostPortTest = Promise.resolve();

/**
 * Determine if the given host/port is in use.
 * @param {string} host
 * @param {number} port
 * @returns {Promise<{ valid: boolean, errorCode?: string, failedConnection?: string }>}*/
export function testHostPort(host, port, ...hostsAndPorts) {
    const promise = lastHostPortTest.then(() => testHostPortCore(host, port, ...hostsAndPorts));
    lastHostPortTest = promise.catch(() => {}); // Don't let a failed test break the chain.
    return promise;
}

/**
 * Determine if the given host/port is in use.
 * @param {string} host
 * @param {number} port
 * @param {(string|number)[]} hostsAndPorts
 * @returns {Promise<{ valid: boolean, errorCode?: string, failedConnection?: string }>}*/
async function testHostPortCore(host, port, ...hostsAndPorts) {
    if (!host && !port) {
        return { valid : true };
    }

    /** @type {Server[]} */
    const servers = [];
    if (hostsAndPorts.length % 2 !== 0) {
        return { valid : false, errorCode : 'Invalid arguments passed to testHostPort' };
    }

    /** @type {(listenHost: string, listenPort: number) => Promise<{ valid: boolean, errorCode?: string, failedConnection?: string}>} */
    const listenTest = (listenHost, listenPort) => {
        const serverPing = createServer();
        servers.push(serverPing);
        return new Promise(resolve => {
            serverPing.listen(listenPort, listenHost, () => {
                resolve({ valid : true });
            }).on('error', err => {
                serverPing.close(_ => resolve({ valid : false, errorCode : err.code, failedConnection : `${listenHost}:${listenPort}` }));
            });
        }).catch(err => ({
            // listen() itself can throw (e.g. out-of-range port). Don't let that reject, as it would
            // leak the other servers, and leave a rejected promise in HostPortTestQueue.
            valid : false, errorCode : err.code, failedConnection : `${listenHost}:${listenPort}`
        }));
    };

    const promises = [listenTest(host, port)];
    for (let i = 0; i < hostsAndPorts.length; ++i) {
        promises.push(listenTest(hostsAndPorts[i++], hostsAndPorts[i]));
    }

    const results = await Promise.all(promises);
    const firstError = results.find(r => !r.valid);

    for (const server of servers) {
        server.close(_ => {}); // Swallow any close() errors.
    }

    return firstError || results[0];
}
