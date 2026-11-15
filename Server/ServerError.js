/**
 * A thin wrapper around an Error that also stores an HTTP status
 * code (e.g. to distinguish between server errors and user errors)
 */
class ServerError extends Error {
    /** @type {number} HTTP response code. */
    code;

    /** @type {boolean} Whether this is an expected error. */
    expected;

    /** @type {string|undefined} The underlying SQLite error code (e.g. SQLITE_BUSY), if this wraps a database error. */
    sqliteCode;

    /**
     * Construct a new ServerError
     * @param {string} message
     * @param {number} code */
    constructor(message, code, expected=false) {
        super(message);
        this.code = code;
        this.expected = expected;
    }

    /**
     * Return a new server error based on the given database error,
     * which will always be a 500 error.
     * @param {Error} err */
    static FromDbError(err) {
        if (err instanceof ServerError) {
            return err;
        }

        const serverError = new ServerError(err.message, 500);

        // Preserve the SQLite error code (e.g. SQLITE_BUSY, SQLITE_CONSTRAINT_PRIMARYKEY) so callers
        // can react to specific failures. Can't use `code`, as that's must always be a valid HTTP status.
        serverError.sqliteCode = err.code;
        return serverError;
    }
}

export default ServerError;
