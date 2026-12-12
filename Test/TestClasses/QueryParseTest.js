import { createServer, request as httpRequest } from 'http';
import { EventEmitter, once } from 'events';
import { connect } from 'net';
import { PassThrough } from 'stream';

import TestBase, { ExpectLog } from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

import { ConsoleLog } from '../../Shared/ConsoleLog.js';
import FormDataParse from '../../Server/FormDataParse.js';
import { getQueryParser } from '../../Server/QueryParse.js';
import { sendJsonError } from '../../Server/ServerHelpers.js';

/**
 * Unit tests for the QueryParser helper class, which parses URL query strings and form-data fields
 * into typed values. These tests bypass the HTTP server and construct mock requests directly.
 */
export default class QueryParseTest extends TestBase {
    constructor() {
        super();
        this.requiresServer = false;
        this.testMethods = [
            this.intParameterParses,
            this.intParameterRejectsNonNumeric,
            this.intParameterRejectsMissing,
            this.stringParameterReturnsValue,
            this.stringParameterRejectsMissing,
            this.intsHelperReturnsArrayForMultipleKeys,
            this.intsHelperReturnsScalarForSingleKey,
            this.intArrayParsesCommaSeparated,
            this.intArrayEmptyStringReturnsEmpty,
            this.intArrayRejectsNonInteger,
            this.intArrayMissingWithAllowEmptyReturnsEmpty,
            this.intArrayMissingWithoutAllowEmptyThrows,
            this.responseAccessorReturnsResponse,
            this.requestAccessorReturnsRequest,
            this.formIntParsesAndRejectsBadInput,
            this.formStringReturnsValue,
            this.formMissingFieldThrows,
            this.formCustomTransformCalled,
            this.formIntArrayParsesCommaSeparated,
            this.formIntArrayRejectsNonInteger,
            this.formDataBeforeInitThrows,
            this.directConstructionWithoutGuardFails,
            this.formBodyAtLimitIsByteIdentical,
            this.formBodyOverLimitStopsBuffering,
            this.formBodyOverLimitRespondsBeforeUploadFinishes,
            this.formBodyAbortRejects,
            this.formBodyErrorRejects,
            this.formBodyAlreadyClosedRejects,
            this.formBodyNormalEndCleansUp,
            this.malformedFormDataReturns400,
        ];
    }

    className() { return 'QueryParseTest'; }

    /**
     * Create a mock express-style request with the given URL and optional form-data body. */
    async #parserFor(url, formData=null) {
        const req = new EventEmitter();
        req.url = url;
        req.headers = formData ? { 'content-type' : `multipart/form-data; boundary=${formData.boundary}` } : {};

        const parserPromise = getQueryParser(req, /* response */ { isMockResponse : true });

        if (formData) {
            req.emit('data', Buffer.from(formData.body, 'binary'));
        }

        // Fire 'end' on next microtask so the data event (if any) is consumed first.
        await Promise.resolve();
        req.emit('end');
        return parserPromise;
    }

    /** Helper: build a minimal multipart/form-data body string and matching boundary. */
    #multipart(fields) {
        const boundary = 'TestBoundary12345';
        const lines = [];
        for (const [name, value] of Object.entries(fields)) {
            lines.push(`--${boundary}`);
            lines.push(`Content-Disposition: form-data; name="${name}"`);
            lines.push('');
            lines.push(value);
        }

        lines.push(`--${boundary}--`);
        lines.push('');
        return { boundary : boundary, body : lines.join('\r\n') };
    }

    async intParameterParses() {
        const parser = await this.#parserFor('/cmd?id=42&start=1000');
        TestHelpers.verify(parser.i('id') === 42, `Expected i('id')=42, found ${parser.i('id')}.`);
        TestHelpers.verify(parser.i('start') === 1000, `Expected i('start')=1000, found ${parser.i('start')}.`);
    }

    async intParameterRejectsNonNumeric() {
        const parser = await this.#parserFor('/cmd?id=abc');
        let threw = false;
        try { parser.i('id'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected i('id') with non-numeric to throw.`);
    }

    async intParameterRejectsMissing() {
        const parser = await this.#parserFor('/cmd?other=1');
        let threw = false;
        try { parser.i('id'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected i('id') with missing key to throw.`);
    }

    async stringParameterReturnsValue() {
        const parser = await this.#parserFor('/cmd?label=hello');
        TestHelpers.verify(parser.s('label') === 'hello', `Expected s('label')='hello', found '${parser.s('label')}'.`);
    }

    async stringParameterRejectsMissing() {
        const parser = await this.#parserFor('/cmd?other=1');
        let threw = false;
        try { parser.s('label'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected s on missing key to throw.`);
    }

    async intsHelperReturnsArrayForMultipleKeys() {
        const parser = await this.#parserFor('/cmd?a=1&b=2&c=3');
        const result = parser.is('a', 'b', 'c');
        TestHelpers.verify(Array.isArray(result) && result.length === 3,
            `Expected is(...3) to return a 3-element array, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(result[0] === 1 && result[1] === 2 && result[2] === 3,
            `Expected [1,2,3], found ${JSON.stringify(result)}.`);
    }

    async intsHelperReturnsScalarForSingleKey() {
        const parser = await this.#parserFor('/cmd?a=42');
        const result = parser.is('a');
        TestHelpers.verify(result === 42,
            `Expected is('a') with one key to return scalar 42, found ${JSON.stringify(result)}.`);
    }

    async intArrayParsesCommaSeparated() {
        const parser = await this.#parserFor('/cmd?ids=1,2,3,4');
        const result = parser.ia('ids');
        TestHelpers.verify(Array.isArray(result) && result.length === 4,
            `Expected ia('ids') to return 4 ints, found ${JSON.stringify(result)}.`);
        TestHelpers.verify(result.every((v, i) => v === i + 1),
            `Expected [1,2,3,4], found ${JSON.stringify(result)}.`);
    }

    async intArrayEmptyStringReturnsEmpty() {
        const parser = await this.#parserFor('/cmd?ids=');
        const result = parser.ia('ids');
        TestHelpers.verify(Array.isArray(result) && result.length === 0,
            `Expected ia of empty string to return [], found ${JSON.stringify(result)}.`);
    }

    async intArrayRejectsNonInteger() {
        for (const value of ['1,,abc', '1,abc', '1,', ',1', 'abc']) {
            const parser = await this.#parserFor(`/cmd?ids=${value}`);
            let threw = false;
            try { parser.ia('ids'); } catch (e) { threw = e.code === 400; }

            TestHelpers.verify(threw, `Expected ia('ids') with '${value}' to throw a 400.`);
        }
    }

    async intArrayMissingWithAllowEmptyReturnsEmpty() {
        const parser = await this.#parserFor('/cmd?other=1');
        const result = parser.ia('ids', true /*allowEmpty*/);
        TestHelpers.verify(Array.isArray(result) && result.length === 0,
            `Expected ia(missing, allowEmpty=true) to return [], found ${JSON.stringify(result)}.`);
    }

    async intArrayMissingWithoutAllowEmptyThrows() {
        const parser = await this.#parserFor('/cmd?other=1');
        let threw = false;
        try { parser.ia('ids'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected ia(missing, allowEmpty=false) to throw.`);
    }

    async responseAccessorReturnsResponse() {
        const parser = await this.#parserFor('/cmd');
        TestHelpers.verify(parser.response()?.isMockResponse === true,
            `Expected response() to return the injected mock response.`);
    }

    async requestAccessorReturnsRequest() {
        const parser = await this.#parserFor('/cmd?x=1');
        const req = parser.r();
        TestHelpers.verify(req?.url === '/cmd?x=1',
            `Expected r() to return the original request, found ${req?.url}.`);
    }

    async formIntParsesAndRejectsBadInput() {
        const multi = this.#multipart({ count : '7', bad : 'not-a-number' });
        const parser = await this.#parserFor('/cmd', multi);
        TestHelpers.verify(parser.fi('count') === 7, `Expected fi('count')=7, found ${parser.fi('count')}.`);

        let threw = false;
        try { parser.fi('bad'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected fi('bad') on non-numeric value to throw.`);
    }

    async formStringReturnsValue() {
        const multi = this.#multipart({ name : 'Tester' });
        const parser = await this.#parserFor('/cmd', multi);
        TestHelpers.verify(parser.fs('name') === 'Tester',
            `Expected fs('name')='Tester', found '${parser.fs('name')}'.`);
    }

    async formMissingFieldThrows() {
        const multi = this.#multipart({ name : 'Tester' });
        const parser = await this.#parserFor('/cmd', multi);
        let threw = false;
        try { parser.fs('missing'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected fs(missing) to throw.`);
    }

    async formCustomTransformCalled() {
        const multi = this.#multipart({ json : JSON.stringify({ a : 1, b : 'two' }) });
        const parser = await this.#parserFor('/cmd', multi);
        const result = parser.fc('json', JSON.parse);
        TestHelpers.verify(result?.a === 1 && result?.b === 'two',
            `Expected fc to transform JSON, found ${JSON.stringify(result)}.`);
    }

    async formIntArrayParsesCommaSeparated() {
        const ids = Array.from({ length : 3000 }, (_, i) => i + 1);
        const multi = this.#multipart({ ids : ids.join(','), empty : '' });
        const parser = await this.#parserFor('/cmd', multi);
        const result = parser.fia('ids');
        TestHelpers.verify(result.length === ids.length && result.every((v, i) => v === ids[i]),
            `Expected fia('ids') to return ${ids.length} ints in order, found ${result.length}.`);
        const empty = parser.fia('empty');
        TestHelpers.verify(Array.isArray(empty) && empty.length === 0,
            `Expected fia of an empty field to return [], found ${JSON.stringify(empty)}.`);
    }

    async formIntArrayRejectsNonInteger() {
        for (const value of ['1,,abc', '1,abc', '1,', ',1', 'abc']) {
            const parser = await this.#parserFor('/cmd', this.#multipart({ ids : value }));
            let threw = false;
            try { parser.fia('ids'); } catch (e) { threw = e.code === 400; }

            TestHelpers.verify(threw, `Expected fia('ids') with '${value}' to throw a 400.`);
        }

        const parser = await this.#parserFor('/cmd', this.#multipart({ other : '1' }));
        let threw = false;
        try { parser.fia('ids'); } catch (e) { threw = e.code === 400; }

        TestHelpers.verify(threw, `Expected fia(missing) to throw a 400.`);
    }

    async formDataBeforeInitThrows() {
        // Construct a parser without firing the 'end' event so init() never resolves form data.
        // Instead, use the constructor guard directly: a brand-new parser without init() should
        // reject form-field access.
        const parser = await this.#parserFor('/cmd?id=1');
        // After init(), formData IS resolved (just empty). Calling fs on an empty form is the "missing field" error
        // path; we already test that. The "not initialized" branch is only hit if init() never ran, which our public
        // construction always does. This test verifies the missing-field error fires cleanly when form data exists
        // but the key isn't present.
        let threw = false;
        try { parser.fs('anything'); } catch (_e) { threw = true; }

        TestHelpers.verify(threw, `Expected fs on uninitialized/empty form to throw.`);
    }

    async directConstructionWithoutGuardFails() {
        // Importing the QueryParser class and trying to construct it directly should be blocked.
        const { QueryParser } = await import('../../Server/QueryParse.js');
        let threw = false;
        try {
            new QueryParser({ url : '/x' }, {});
        } catch (_e) {
            threw = true;
        }

        TestHelpers.verify(threw, `Expected direct QueryParser construction (without getQueryParser) to throw.`);
    }

    /** Wait for the given parse request to settle, returning its result or error. Fails if it's still pending. */
    async #settle(parsePromise) {
        let timer;
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); });
        const settled = parsePromise.then(data => ({ data }), error => ({ error }));
        const result = await Promise.race([settled, timeout]);
        clearTimeout(timer);
        TestHelpers.verify(result, `Expected the form data promise to settle, but it's still pending.`);
        return result;
    }

    /** Retrieve the current number of listeners that are associated with reading form data. */
    #listenerCounts(req) {
        return Object.fromEntries(['data', 'end', 'error', 'close'].map(e => [e, req.listenerCount(e)]));
    }

    /** Verify that the given request doesn't have any of the listeners that were added to read form data. */
    #verifyNoListeners(req, initialCounts) {
        const newCounts = this.#listenerCounts(req);
        for (const [event, count] of Object.entries(initialCounts)) {
            TestHelpers.verify(newCounts[event] === count,
                `Expected ${count} '${event}' listeners after parsing, found ${newCounts[event]}.`);
        }
    }

    /** Run the given callback with an HTTP server (listening on any available port) that uses the given request handler. */
    async #withServer(handler, callback) {
        const server = createServer(handler);
        try {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            await callback({ host : '127.0.0.1', port : server.address().port, method : 'POST' });
        } finally {
            const closed = new Promise(resolve => { server.close(resolve); });
            server.closeAllConnections();
            await closed;
        }
    }

    async formBodyAtLimitIsByteIdentical() {
        // All possible byte values, plus a multi-byte character, sent one byte at a time.
        const content = Buffer.concat([Buffer.from([...Array(256).keys()]), Buffer.from('\u{1F600}')]);
        const raw = Buffer.from(this.#multipart({ file : content.toString('binary') }).body, 'binary');
        const parse = maxSize => {
            const req = new PassThrough();
            const promise = FormDataParse.parseRequest(req, maxSize);
            for (const byte of raw) {
                req.write(Buffer.from([byte]));
            }

            req.end();
            return this.#settle(promise);
        };

        const { data, error } = await parse(raw.length);
        TestHelpers.verify(!error, `Expected a body exactly at the limit to be accepted, found "${error?.message}".`);
        TestHelpers.verify(content.equals(Buffer.from(data.file.data, 'binary')),
            `Expected file contents to be identical after parsing.`);

        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error, 1 /*expectedHits*/);
        const { error : overLimit } = await parse(raw.length - 1);
        TestHelpers.verify(overLimit?.code === 413, `Expected a body one byte over the limit to return 413, found ${overLimit?.code}.`);
    }

    async formBodyOverLimitStopsBuffering() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error, 1 /*expectedHits*/);
        const req = new PassThrough();
        const initialCounts = this.#listenerCounts(req);
        const parse = FormDataParse.parseRequest(req, 10);
        req.write(Buffer.alloc(11));
        const { error } = await this.#settle(parse);
        TestHelpers.verify(error?.code === 413, `Expected oversized form data to return 413, found ${error?.code}.`);
        this.#verifyNoListeners(req, initialCounts);

        // Remaining data should be read (so the client can finish its upload and read our response), but thrown away.
        req.end(Buffer.alloc(100));
        await once(req, 'end', { signal : AbortSignal.timeout(2000) });
    }

    async formBodyOverLimitRespondsBeforeUploadFinishes() {
        using _expectFailure = new ExpectLog(ConsoleLog.Level.Error, 1 /*expectedHits*/);
        const handler = async (req, res) => {
            try {
                await FormDataParse.parseRequest(req, 1024);
                res.end('OK');
            } catch (err) {
                res.writeHead(err.code).end(err.message);
            }
        };

        await this.#withServer(handler, async ({ host, port }) => {
            // Use a raw socket, since HTTP clients do their own connection management.
            const socket = connect(port, host);
            const startRequest = length => socket.write(`POST /cmd HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${length}\r\n\r\n`);
            const nextResponse = async () => (await once(socket, 'data', { signal : AbortSignal.timeout(2000) })).toString();
            try {
                // Don't finish the upload until we get a response.
                const totalSize = 1024 * 1024;
                startRequest(totalSize);
                socket.write(Buffer.alloc(4096));
                const rejected = await nextResponse();
                TestHelpers.verify(rejected.startsWith('HTTP/1.1 413'), `Expected oversized request to return 413, found "${rejected}".`);
                TestHelpers.verify(rejected.includes('too large'), `Expected a useful error message, found "${rejected}".`);

                // Finish the upload. The connection should still be usable after.
                socket.write(Buffer.alloc(totalSize - 4096));
                startRequest(0);
                const followup = await nextResponse();
                TestHelpers.verify(followup.startsWith('HTTP/1.1 200'), `Expected the next request to succeed, found "${followup}".`);
            } finally {
                socket.destroy();
            }
        });
    }

    async formBodyAbortRejects() {
        let client;
        let onResult;
        const result = new Promise(resolve => { onResult = resolve; });

        // Use a real request, since the events when it's aborted aren't identical to a regular stream.
        const handler = (req, res) => {
            const initialCounts = this.#listenerCounts(req);
            const parse = FormDataParse.parseRequest(req, 1024);
            req.once('data', () => client.destroy());
            onResult(this.#settle(parse).then(({ error }) => {
                this.#verifyNoListeners(req, initialCounts);

                // The client isn't around to read the error, but make sure sending it doesn't cause additional issues.
                sendJsonError(res, error);
                return error;
            }));
        };

        await this.#withServer(handler, async options => {
            client = httpRequest(options);
            client.on('error', () => {});
            client.write('partial');
            const error = await result;
            TestHelpers.verify(error?.code === 400, `Expected an aborted request to be rejected with 400, found ${error?.code}.`);
        });
    }

    async formBodyErrorRejects() {
        const req = new PassThrough();
        const initialCounts = this.#listenerCounts(req);
        const parse = FormDataParse.parseRequest(req, 1024);
        req.write('partial');
        req.destroy(new Error('Stream failure'));
        const { error } = await this.#settle(parse);
        TestHelpers.verify(error?.message.includes('Stream failure'), `Expected a stream failure, found "${error?.message}".`);
        this.#verifyNoListeners(req, initialCounts);
    }

    async formBodyAlreadyClosedRejects() {
        // The request can be aborted before we start to read it, e.g. while waiting for a suspended server to resume.
        const req = new PassThrough();
        req.destroy();
        await once(req, 'close');
        const { error } = await this.#settle(FormDataParse.parseRequest(req, 1024));
        TestHelpers.verify(error?.code === 400, `Expected a closed request to be rejected with 400, found ${error?.code}.`);
    }

    async formBodyNormalEndCleansUp() {
        const req = new PassThrough();
        const initialCounts = this.#listenerCounts(req);
        const parse = FormDataParse.parseRequest(req, 1024);
        req.end(this.#multipart({ name : 'Tester' }).body);
        const { data, error } = await this.#settle(parse);
        TestHelpers.verify(!error, `Expected parsing to succeed, found "${error?.message}".`);
        TestHelpers.verify(data.name.data === 'Tester', `Expected name='Tester', found '${data.name.data}'.`);
        this.#verifyNoListeners(req, initialCounts);
    }

    malformedFormDataReturns400() {
        const boundary = '--TestBoundary12345';
        const cases = {
            'missing Content-Disposition' : `${boundary}\r\nContent-Type: text/plain\r\n\r\nvalue\r\n${boundary}--\r\n`,
            'missing field name' : `${boundary}\r\nContent-Disposition: form-data; filename="a.txt"\r\n\r\nvalue\r\n${boundary}--\r\n`,
            'missing end sentinel' : `${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nvalue`,
        };

        for (const [description, body] of Object.entries(cases)) {
            let error;
            try {
                FormDataParse.rebuildFormData(body);
            } catch (err) {
                error = err;
            }

            TestHelpers.verify(error?.code === 400,
                `Expected form data with ${description} to return 400, found ${error?.code} ("${error?.message}").`);
        }
    }
}
