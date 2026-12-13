import { existsSync, readFileSync } from 'fs';
import { createServer as createHttpsServer } from 'https';

import ConfigBase from './ConfigBase.js';
import { ContextualLog } from '../../Shared/ConsoleLog.js';
import { validPort } from './ConfigHelpers.js';

/** @typedef {!import('./ConfigBase').ConfigBaseProtected} ConfigBaseProtected */
/** @typedef {!import('./ConfigBase').GetOrDefault} GetOrDefault */
/** @template T @typedef {!import('/Shared/ServerConfig').Setting<T>} Setting<T> */

/**
 * @typedef {{
*  enabled?: boolean,
*  sslHost?: string,
*  sslPort?: number,
*  certType?: 'pfx'|'pem',
*  pfxPath?: string,
*  pfxPassphrase?: string,
*  pemCert?: string,
*  pemKey?: string,
*  sslOnly?: boolean,
* }} RawSslConfig
*/

const Log = ContextualLog.Create('EditorConfig');

export default class SslConfig extends ConfigBase {
    /** @type {ConfigBaseProtected} */
    #Base = {};
    /** @type {Setting<boolean>} */
    enabled;

    /** @type {Setting<string>} */
    sslHost;
    /** @type {Setting<number>} */
    sslPort;

    /** @type {Setting<string>} */
    certType;

    /** @type {Setting<string>} */
    pfxPath;
    /** @type {Setting<string>} */
    pfxPassphrase;

    /** @type {Setting<string>} */
    pemCert;
    /** @type {Setting<string>} */
    pemKey;

    /** @type {Setting<boolean>} */
    sslOnly;

    /**
     * Whether HTTPS is actually enabled. 'enabled' reflects the config file, so it stays on (but is marked
     * invalid) if there's a problem with the certificate, otherwise saving unrelated settings would also
     * permanently turn HTTPS off in the config file.
     * @type {boolean} */
    active = false;

    constructor(json) {
        const baseClass = {};
        super(json, baseClass);
        this.#Base = baseClass;
        if (!json) {
            Log.warn('SSL settings not found in config, setting defaults');
        }

        this.enabled = this.#getOrDefault('enabled', false);
        this.sslHost = this.#getOrDefault('sslHost', '0.0.0.0');
        this.sslPort = this.#getOrDefault('sslPort', 3233);
        this.certType = this.#getOrDefault('certType', 'pfx');
        this.pfxPath = this.#getOrDefault('pfxPath', '');
        this.pfxPassphrase = this.#getOrDefault('pfxPassphrase', '');
        this.pemCert = this.#getOrDefault('pemCert', '');
        this.pemKey = this.#getOrDefault('pemKey', '');
        this.sslOnly = this.#getOrDefault('sslOnly', false);

        const pfxSet = this.pfxPath.value() && this.pfxPassphrase.value();
        const pemSet = this.pemCert.value() && this.pemKey.value();
        if (this.certType.isDefault() && pemSet && !pfxSet) {
            // No cert type, and only PEM is set. Do this even if SSL isn't
            // enabled, since this is also what's displayed in client settings.
            this.certType.setValue('pem');
        }

        if (!this.enabled.value()) {
            // Not enabled, we don't care if anything's invalid.
            return;
        }

        if (!validPort(this.sslPort.value())) {
            this.sslPort.setValid(false, 'Port must be between 1 and 65535');
            this.#disable(`Invalid HTTPS port "${this.sslPort.value()}".`);
            return;
        }

        if (!pfxSet && !pemSet) {
            this.#disable('SSL enabled, but no valid PFX or PEM certificate.');
            return;
        }

        const certType = this.certType.value();
        if (!certType) {
            // Empty cert type - prefer PFX, but if not set, try PEM
            this.certType.setValue(pfxSet ? 'pfx' : 'pem');
        } else if (certType.toLowerCase() === 'pfx' ? !pfxSet : !pemSet) {
            this.#disable(`SSL enabled with ${certType}, but cert/key not set.`);
            return;
        }

        // Make sure we keep the lowercase version to make our lives easier
        this.certType.setValue(this.certType.value().toLowerCase());

        // Ensure files exist
        if (this.certType.value() === 'pfx') {
            if (!existsSync(this.pfxPath.value())) {
                this.#disable(`PFX file "${this.pfxPath.value()}" could not be found.`);
                return;
            }
        } else if (!existsSync(this.pemCert.value()) || !existsSync(this.pemKey.value())) {
            this.#disable('PEM cert/key not found.');
            return;
        }

        // Ensure cert/key are valid.
        try {
            createHttpsServer(this.sslKeys(), () => {}).close();
        } catch (err) {
            this.#disable(`SSL server creation failed: ${err.message}`);
            return;
        }

        this.active = true;
    }

    /**
     * Don't enable HTTPS for this run because of a certificate problem. The config file's value is left
     * alone, but marked invalid so the client can show why HTTPS isn't running.
     * @param {string} reason */
    #disable(reason) {
        Log.warn(`${reason} Disabling SSL.`);
        this.enabled.setValid(false, `HTTPS is enabled, but could not be started: ${reason}`);
    }

    /**
     * Return the certificate options given the selected certificate type. */
    sslKeys() {
        const opts = {};
        if (this.certType.value().toLowerCase() === 'pfx') {
            opts.pfx = readFileSync(this.pfxPath.value());
            opts.passphrase = this.pfxPassphrase.value();
        } else {
            opts.cert = readFileSync(this.pemCert.value());
            opts.key = readFileSync(this.pemKey.value());
        }

        return opts;
    }

    /** Forwards to {@link ConfigBase}s `#getOrDefault`
     * @type {GetOrDefault} */
    #getOrDefault(key, defaultValue=null) {
        return this.#Base.getOrDefault(key, defaultValue);
    }
}
