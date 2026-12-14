// Copyright 2025-2026 Rik Essenius
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License. You may obtain a copy of the License at
//
//   http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is
// distributed on an "AS IS" BASIS WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and limitations under the License.

'use strict';

const { ERROR_TYPE, HTTP_METHOD, RETRY_CONFIG, STATE } = require('./constants');
const { classifyError, createEventSourceDependencies, httpRequest } = require('./connectionUtils');
const { Resource } = require('./resource');
const { FetchEventSource } = require('./fetchEventSource');

const OPENHAB = 'OpenHAB';

/** OpenhabConnection class for managing OpenHAB connections and event handling */
class OpenhabConnection {
    constructor(config, dependencies = {}) {
        this.dependencies = {
            eventSourceImpl: FetchEventSource /*getEventSource()*/,
            setTimeoutImpl: setTimeout,
            clearTimeoutImpl: clearTimeout,
            httpRequest: httpRequest,
            now: Date.now,
            onMessage: async () => {},
            onStateChange: async () => {},
            onError: async () => {},
            ...dependencies,
        };

        // config was already be validated by the node, so we can assume it's correct here
        this.config = config;
        this.eventSource = null;
        this.retryTimer = null;
        this.retryAttempts = 0;
        this.currentRetryDelay = RETRY_CONFIG.EVENTSOURCE_INITIAL_DELAY;
        this.state = STATE.DOWN;
        this.eventSourceEndPoint = Resource.streamUrl(config.eventFilter);
        this.healthProbeEndPoint = Resource.ROOT_URL;

        this.cache = {
            items: { data: null, timestamp: 0 },
            things: { data: null, timestamp: 0 },
        };
        this.CACHE_TTL = 30000; // ms, adjust as needed
    }

    async close() {
        await this._enterDown();
    }

    /** Get all the resources of a certain type, using caching */
    async getResources(concept, endpoint) {
        const now = this.dependencies.now();
        const cacheEntry = this.cache[concept];
        if (!cacheEntry) {
            return { ok: false, status: 404, message: `Resource type: '${concept}' not found` };
        }

        if (cacheEntry.data && now - cacheEntry.timestamp < this.CACHE_TTL) {
            return { ok: true, data: cacheEntry.data }; // return cached
        }

        const url = this.config.url + endpoint;
        const result = await this.dependencies.httpRequest(url, this.config);
        if (!result.ok) {
            // return the cached data if the call failed, but keep ok on false
            if (cacheEntry.data) {
                return { ...result, data: cacheEntry.data };
            }
            // return the failure, making sure there is a status code
            return { ...result, status: result.status ?? 503 };
        }
        console.log('Refreshing cache');
        cacheEntry.data = result.data;
        cacheEntry.timestamp = now;
        return result;
    }

    async sendRequest(endPoint, method = HTTP_METHOD.GET, payload = null) {
        if (this.state !== STATE.UP)
            return { ok: false, type: ERROR_TYPE.SYSTEM, retry: true, message: `${OPENHAB} offline` };
        const url = this.config.url + endPoint;
        const result = await this.dependencies.httpRequest(url, this.config, {
            method,
            body: payload ?? undefined,
        });

        return this._handleResponse(result);
    }

    startEventSource() {
        this._closeEventSource();
        const esDependencies = {
            ...createEventSourceDependencies(this.config),
            onOpen: async () => this._enterUp(),
            onMessage: async (event) => this.dependencies.onMessage(event),
            onError: async (error) => this._handleEventSourceError(error),
        };
        const url = this.config.url + this.eventSourceEndPoint;
        this.eventSource = new this.dependencies.eventSourceImpl(url, esDependencies);
        this.eventSource.start().catch(error => console.error('EventSource failed', error));
    }

    // ---- Private methods ----

    _clearRetryTimer() {
        if (this.retryTimer) {
            this.dependencies.clearTimeoutImpl(this.retryTimer);
            this.retryTimer = null;
        }
    }

    _closeEventSource() {
        if (this.eventSource) {
            this.eventSource.close();
            this.eventSource = null;
        }
    }

    async _enterConnecting() {
        if (this.state === STATE.CONNECTING || this.state === STATE.WAITING) return;
        await this._setState(STATE.CONNECTING);
        this._closeEventSource();
        this._clearRetryTimer();
        this._scheduleReconnect();
    }

    async _enterDown() {
        if (this.state === STATE.DOWN) return;
        await this._setState(STATE.DOWN);
        this._clearRetryTimer();
        this._closeEventSource();
    }

    async _enterUp() {
        if (this.state === STATE.UP) return;
        this.retryAttempts = 0;
        this.currentRetryDelay = RETRY_CONFIG.EVENTSOURCE_INITIAL_DELAY;
        this._clearRetryTimer();
        await this._setState(STATE.UP);
    }

    async _handleEventSourceError(error) {
        if (this._isPhantomError(error)) return;

        const err = classifyError(error);
        
        // 404 is a special case, as it can be both a config error and the server being down
        if (error?.type === ERROR_TYPE.HTTP && error?.status === 404) {
           const healthy = await this._probeHealth();
            if (!healthy) {
                await this._enterConnecting();
                return;
            }
        }

        if (!err.retry) {
            console.log('Unrecoverable error. Please check controller configuration:', err, error);
            await this.dependencies.onError(err);
            await this.close();
            return;
        }

        console.log('Retryable error: ', err);
        await this._enterConnecting();
    }

    // check if the request result implies that the system is offline, and handle if so
    async _handleResponse(result) {
        const HEALTH_CHECK_STATUSES = new Set([404, 500]);

        if (!result.ok) {
            if (!result.retry && HEALTH_CHECK_STATUSES.has(result.status)) {
                const healthy = await this._probeHealth();
                if (healthy) {
                    result.type = ERROR_TYPE.DOMAIN;
                } else {
                    result.type = ERROR_TYPE.SYSTEM;
                    result.retry = true;
                }
            }
            if (result.retry) {
                await this._enterConnecting();
                result.message = `${OPENHAB} offline` + (result.message ? ` (${result.message})` : '');
            }
        }

        return result;
    }

    /** Check if the error is a phantom error, which can be ignored. */
    _isPhantomError(err) {
        if (err == null || typeof err !== 'object') return false;
        if (!err.type || typeof err.type !== 'object') return false;
        return Object.keys(err.type).length === 0;
    }

    async _setState(state) {
        if (this.state === state) return;
        this.state = state;
        await this.dependencies.onStateChange(state);
    }

    // this is always reachable without authentication
    async _probeHealth() {
        const probeUrl = this.config.url + this.healthProbeEndPoint;
        const result = await this.dependencies.httpRequest(probeUrl, this.config, { method: HTTP_METHOD.GET });
        return result.ok === true;
    }

    _scheduleReconnect() {

        // avoid retry storms by adding a random jitter of up to 30% of the current retry delay. 
        // This is especially important if multiple nodes are configured with the same OpenHAB URL, 
        // as they would otherwise all retry at the same time and cause unnecessary load on the system.
        const jitter = Math.random() * this.currentRetryDelay * 0.3;

        if (this.retryTimer) return; // already scheduled
        this._setState(STATE.WAITING).catch(console.error);
        this.retryTimer = this.dependencies.setTimeoutImpl(async () => {
            this.retryTimer = null;
            this.retryAttempts++;

            // in case close() was called in between
            if (this.state !== STATE.WAITING) return;

            await this._setState(STATE.CONNECTING);

            const healthy = await this._probeHealth();

            if (healthy) {
                this.startEventSource();
                return;
            }

            this.currentRetryDelay = Math.min(
                this.currentRetryDelay * RETRY_CONFIG.EVENTSOURCE_BACKOFF_FACTOR,
                RETRY_CONFIG.EVENTSOURCE_MAX_RETRY_DELAY
            );

            this._scheduleReconnect();
        }, this.currentRetryDelay + jitter);
    }
}

function createOpenhabConnection(config, dependencies) {
    return new OpenhabConnection(config, dependencies);
}

module.exports = { OpenhabConnection, createOpenhabConnection };
