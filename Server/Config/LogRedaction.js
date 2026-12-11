import { ServerSettings } from '../../Shared/ServerConfig.js';

/** Names of settings that shouldn't be written to logs. */
const SecretSettings = new Set([ServerSettings.PfxPassphrase, ServerSettings.Password]);

/**
 * Hide the values of settings that shouldn't be logged. Can be passed directly into JSON.stringify.
 * @param {string} key
 * @param {any} value */
export function redactSecrets(key, value) {
    return SecretSettings.has(key) && value ? '[hidden]' : value;
}
