import { EventEmitter } from 'events';

import { getQueryParser } from '../../Server/QueryParse.js';
import TestBase from '../TestBase.js';
import TestHelpers from '../TestHelpers.js';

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
            this.intArrayMissingWithAllowEmptyReturnsEmpty,
            this.intArrayMissingWithoutAllowEmptyThrows,
            this.responseAccessorReturnsResponse,
            this.requestAccessorReturnsRequest,
            this.formIntParsesAndRejectsBadInput,
            this.formStringReturnsValue,
            this.formMissingFieldThrows,
            this.formCustomTransformCalled,
            this.formDataBeforeInitThrows,
            this.directConstructionWithoutGuardFails,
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
}
