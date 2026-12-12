import { ServerConfigState, ServerSettings } from '../../Shared/ServerConfig.js';

import { ServerEvents, waitForServerEvent } from '../ServerEvents.js';
import { ServerState, SetServerState } from '../ServerState.js';
import { Config } from '../Config/MarkerEditorConfig.js';
import { DetachedSession } from '../DetachedSession.js';
import { PostCommands } from '../../Shared/PostCommands.js';
import { registerCommand } from './PostCommand.js';
import { sendJsonSuccess } from '../ServerHelpers.js';
import ServerError from '../ServerError.js';
import { settingValue } from '../Config/ConfigHelpers.js';

/** @typedef {!import('express').Response} ExpressResponse */

/** @typedef {!import('/Shared/ServerConfig').SerializedConfig} SerializedConfig */
/** @typedef {!import('/Shared/ServerConfig').TypedSetting<T>} TypedSetting<T> */

/**
 * Retrieve a subset of the app configuration that the frontend needs access to.
 * This is only async to conform with the command handler signature. */
function getConfig() {
    return Config.serialize();
}

/**
 * Validate a serialized config file.
 * @param {SerializedConfig} config */
function validateConfig(config) {
    return Config.validateConfig(config);
}

/**
 * Validate a single setting of the server configuration.
 * @param {string} setting
 * @param {string} value */
async function validateConfigValue(setting, value) {
    let asJson;
    try {
        asJson = JSON.parse(value);
    } catch (_ex) {
        throw new ServerError(`Invalid configuration value. Expected JSON object, but couldn't parse it`, 400);
    }

    const checkedSetting = await Config.validateField(setting, asJson);
    if (setting === ServerSettings.Password) {
        // Don't pass the actual password back to the client.
        checkedSetting.setValue('');
    }

    return checkedSetting.serialize();
}

/**
 * Replace the current configuration with the given configuration, if valid.
 * @param {SerializedConfig} config
 * @param {ExpressResponse} response */
async function setConfig(config, response) {
    // A detached session is tied to the database it was forked from, and commits back to that path.
    // Changing the database out from under it would commit changes to the wrong (or a missing) database.
    if (DetachedSession?.active()) {
        const newDatabasePath = config?.[ServerSettings.Database] ? settingValue(config[ServerSettings.Database]) : undefined;
        if (newDatabasePath && newDatabasePath !== Config.liveDatabasePath()) {
            throw new ServerError(
                'Cannot change the Plex database path while detached mode is active. Commit or discard pending changes first.',
                409);
        }
    }

    const oldConfigState = Config.getValid();
    const newConfig = await Config.trySetConfig(config);
    if (!newConfig.success) {
        // Nothing was saved, so there's nothing to reload. Even if we didn't have a valid config before, reloading
        // won't get us one, and without a config file at all it would try to run the command line setup.
        sendJsonSuccess(response, newConfig);
        return;
    }

    switch (newConfig.config.state) {
        case ServerConfigState.FullReloadNeeded:
            await waitForServerEvent(ServerEvents.HardRestart, response, newConfig);
            break;
        case ServerConfigState.ReloadNeeded:
            await waitForServerEvent(ServerEvents.SoftRestart, response, newConfig);
            break;
        default:
            // If we were previously in a valid state, we can just mark the server as
            // running and return. Otherwise, we need to do a reload, since an invalid
            // state implies we haven't set up any of our core classes.
            if (oldConfigState === ServerConfigState.Valid) {
                SetServerState(ServerState.Running);
                sendJsonSuccess(response, newConfig);
            } else {
                await waitForServerEvent(ServerEvents.SoftRestart, response, newConfig);
            }
            break;
    }
}

/**
 * Register all commands related to server configuration.
 * Validation commands use form fields to "hide" values from logging so we
 * don't log password validation information. */
export function registerConfigCommands() {
    registerCommand(PostCommands.GetConfig, _ => getConfig());
    registerCommand(PostCommands.ValidateConfig, q => validateConfig(q.fc('config', JSON.parse)));
    registerCommand(PostCommands.ValidateConfigValue, q => validateConfigValue(q.fs('setting'), q.fs('value')));
    registerCommand(PostCommands.SetConfig, q => setConfig(q.fc('config', JSON.parse), q.response()), true /*ownsResponse*/);
}
