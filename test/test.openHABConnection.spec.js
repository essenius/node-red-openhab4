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

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const { STATE, ERROR_TYPE, RETRY_CONFIG } = require('../lib/constants');
const { OpenhabConnection } = require('../lib/openhabConnection');
const { FetchEventSource } = require('../lib/fetchEventSource');

let httpRequestStub;
let MockEventSource;
let fakeSetTimeout;
let fakeClearTimeout;
let scheduledFn;
let createOpenhabConnection;

function createConnection(configOverrides = {}, dependencyOverrides = {}) {
    return createOpenhabConnection(
        {
            url: 'http://localhost:8080',
            token: '',
            username: '',
            password: '',
            isHttps: false,
            ...configOverrides,
        },
        {
            eventSourceImpl: MockEventSource,
            setTimeoutImpl: fakeSetTimeout,
            clearTimeoutImpl: fakeClearTimeout,
            ...dependencyOverrides,
        }
    );
}

describe('openhabConnection tests', function () {
    beforeEach(() => {
        httpRequestStub = sinon.stub();

        MockEventSource = class {
            constructor(url, dependencies) {
                this.url = url;
                this.dependencies = dependencies;
                this.start = sinon.stub().resolves();
                this.close = sinon.spy();
            }

            __mockMarker() {
                // dummy to satisfy SonarQube
            }
        };

        fakeSetTimeout = sinon.stub().callsFake((fn, _delay) => {
            scheduledFn = fn;
            return 'timer';
        });

        fakeClearTimeout = sinon.spy();

        const module = proxyquire('../lib/openhabConnection', {
            './connectionUtils': {
                httpRequest: httpRequestStub,
                getEventSource: () => MockEventSource,
                addAuthHeader: () => {},
            },
        });
        createOpenhabConnection = module.createOpenhabConnection;
    });

    // ----------------------------
    // HTTP BEHAVIOR
    // ----------------------------

    describe('OpenhabConnection sendRequest', function () {
        it('should sanitize parameter and reject when not UP', async function () {
            const connection = createConnection.call(this, { eventFilter: '*/items/*' });
            expect(connection.eventSourceEndPoint).to.equal('/rest/events?topics=*%2Fitems%2F*');

            const result = await connection.sendRequest('/rest/items');

            expect(result.ok).to.be.false;
            expect(result.type).to.equal(ERROR_TYPE.SYSTEM);
        });

        it('should stay UP when a message arrives', async function () {
            const connection = createConnection.call(this);
            expect(connection.eventSourceEndPoint).to.equal('/rest/events');

            connection.state = STATE.UP;

            httpRequestStub.resolves({
                ok: true,
                data: {},
                status: 200,
            });

            await connection.sendRequest('/rest/items');
            expect(connection.state).to.equal(STATE.UP);
        });

        it('should enter CONNECTING on retryable error', async function () {
            const connection = createConnection.call(this);

            connection.state = STATE.UP;

            httpRequestStub.resolves({
                ok: false,
                retry: true,
                status: 500,
                message: 'internal server error',
            });

            const response = await connection.sendRequest('/rest/items');

            expect(connection.state).to.equal(STATE.WAITING);
            expect(response.message).to.equal('OpenHAB offline (internal server error)');
        });

        [
            {
                name: 'health probe succeeds → state stays UP',
                secondResponse: { ok: true },
                expectedState: STATE.UP,
            },
            {
                name: 'health probe fails → state moves to CONNECTING → WAITING',
                secondResponse: { ok: false },
                expectedState: STATE.WAITING,
            },
        ].forEach(({ name, secondResponse, expectedState }) => {
            it(`should call health probe for 404/500 without retry flag and ${name}`, async function () {
                const connection = createConnection.call(this);
                connection.state = STATE.UP;

                httpRequestStub
                    .onFirstCall()
                    .resolves({ ok: false, retry: false, status: 404 })
                    .onSecondCall()
                    .resolves(secondResponse);

                const response = await connection.sendRequest('/rest/items');

                expect(httpRequestStub.calledTwice).to.be.true;
                expect(connection.state, `State after probe: ${name}`).to.equal(expectedState);
                if (!secondResponse.ok) {
                    expect(response.message).to.equal('OpenHAB offline');
                }
            });
        });
    });

    // ----------------------------
    // SSE LIFECYCLE
    // ----------------------------

    describe('OpenhabConnection EventSource lifecycle', function () {
        it('should create EventSource with correct URL', function () {
            const connection = createConnection.call(this);
            connection.startEventSource();

            expect(connection.eventSource).to.be.instanceOf(MockEventSource);
            expect(connection.eventSource.url).to.include('/rest/events');
        });

        it('should transition to UP on open', async function () {
            const stateSpy = sinon.spy();
            const connection = createConnection.call(this, {}, { onStateChange: stateSpy });
            expect(connection.state, 'State DOWN right after start').to.equal(STATE.DOWN);

            connection.startEventSource();
            await connection.eventSource.dependencies.onOpen();

            expect(connection.state, 'State UP after startEventSource and onOpen').to.equal(STATE.UP);
            expect(stateSpy.calledWith(STATE.UP), 'StateSpy called with UP').to.be.true;
        });

        it('should transition to DOWN on non-retryable error', async function () {
            const connection = createConnection.call(this);
            connection.startEventSource();
            await connection.eventSource.dependencies.onError({
                type: ERROR_TYPE.TRANSPORT,
                error: { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } },
            });
            expect(connection.state).to.equal(STATE.DOWN);
        });

        it('should transition to CONNECTING → WAITING on retryable error', async function () {
            const connection = createConnection.call(this);
            connection.startEventSource();
            await connection.eventSource.dependencies.onError({
                type: ERROR_TYPE.TRANSPORT,
                error: { cause: { code: 'ECONNREFUSED' } },
            });
            expect(connection.state).to.equal(STATE.WAITING);
            const setStateSpy = sinon.spy(connection, '_setState');
            connection._scheduleReconnect();
            expect(setStateSpy.notCalled).to.be.true;
            setStateSpy.restore();
        });

        
        it('should transition to CONNECTING → WAITING on 404 error', async function () {
            const connection = createConnection.call(this);

            httpRequestStub.resolves({
                ok: false,
                status: 404,
                message: 'Not Found',
            });
            connection.startEventSource();
            await connection.eventSource.dependencies.onError({
                type: ERROR_TYPE.HTTP,
                status: 404,
            });
            expect(connection.state).to.equal(STATE.WAITING);
            const setStateSpy = sinon.spy(connection, '_setState');
            connection._scheduleReconnect();
            expect(setStateSpy.notCalled).to.be.true;
            setStateSpy.restore();
        });

        it('should not call state change if the state has not changed', async function () {
            const onStateChangeSpy = sinon.spy();
            const connection = createConnection.call(this, {}, { onStateChange: onStateChangeSpy });
            connection.startEventSource();
            await connection._setState(STATE.DOWN);
            expect(onStateChangeSpy.notCalled).to.be.true;
        });

        [
            { name: 'undefined', payload: undefined, ignored: false },
            { name: 'null', payload: null, ignored: false },
            { name: 'string', payload: 'error', ignored: false },
            { name: 'number', payload: 42, ignored: false },
            { name: 'bool', payload: true, ignored: false },
            { name: 'object without type', payload: { ignored: 'fail' }, ignored: false },
            { name: 'object with empty type', payload: { type: {} }, ignored: true },
            { name: 'object with non-empty type', payload: { type: { code: 123 } }, ignored: false },
        ].forEach(({ name, payload, ignored }) => {
            it(`should ${ignored ? '' : 'not '}ignore errors with payload ${name}`, async function () {
                const connection = createConnection.call(this);
                connection.startEventSource();
                await connection.eventSource.dependencies.onOpen();
                await connection.eventSource.dependencies.onError(payload);
                expect(connection.state === STATE.UP, ` test: ${name}`).to.equal(ignored);
            });
        });
    });

    // ----------------------------
    // RETRY SCHEDULER
    // ----------------------------

    describe('OpenhabConnection Retry scheduler', function () {
        it('should schedule reconnect when entering CONNECTING', async function () {
            const connection = createConnection.call(this);
            await connection._enterConnecting();
            expect(fakeSetTimeout.calledOnce).to.be.true;
            await connection._enterConnecting();
            expect(fakeSetTimeout.calledOnce, 'Timeout() not called again').to.be.true;
        });

        it('should increase backoff when probe unhealthy', async function () {
            const connection = createConnection.call(this);
            sinon.stub(connection, '_probeHealth').resolves(false);
            await connection._enterConnecting();

            await scheduledFn();

            expect(connection.retryAttempts).to.equal(1);
            expect(connection.currentRetryDelay).to.equal(
                RETRY_CONFIG.EVENTSOURCE_INITIAL_DELAY * RETRY_CONFIG.EVENTSOURCE_BACKOFF_FACTOR
            );
        });

        it('should restart EventSource when probe healthy', async function () {
            const connection = createConnection.call(this);
            sinon.stub(connection, '_probeHealth').resolves(true);
            const startSpy = sinon.spy(connection, 'startEventSource');
            await connection._enterConnecting();

            await scheduledFn();

            expect(startSpy.calledOnce).to.be.true;
        });

        it('should not restart after close()', async function () {
            const connection = createConnection.call(this);
            sinon.stub(connection, '_probeHealth').resolves(true);
            const startSpy = sinon.spy(connection, 'startEventSource');

            await connection._enterConnecting();
            connection.close();
            await scheduledFn();

            expect(startSpy.notCalled).to.be.true;
        });
    });

    // ----------------------------
    // STATE CALLBACKS
    // ----------------------------

    describe('OpenhabConnection State change callback', function () {
        it('should notify on state changes', async function () {
            const stateSpy = sinon.spy();

            const connection = createConnection.call(
                this,
                {},
                {
                    onStateChange: stateSpy,
                }
            );

            await connection._enterConnecting();
            expect(stateSpy.calledWith(STATE.CONNECTING)).to.be.true;
            expect(stateSpy.calledWith(STATE.WAITING)).to.be.true;
            await connection._enterConnecting();
            await connection._enterUp();
            expect(stateSpy.calledWith(STATE.UP)).to.be.true;
            await connection._enterUp();
            await connection._enterDown();
            expect(stateSpy.calledWith(STATE.DOWN)).to.be.true;
            await connection._enterDown();

            expect(stateSpy.callCount).to.equal(4, 'Not called if not changed');
        });
    });

    // ----------------------------
    // EVENTSOURCE CALLBACKS
    // ----------------------------

    describe('OpenhabConnection EventSource event tests', function () {
        it('should start EventSource and handle open, error, and message events', async function () {
            const messageSpy = sinon.spy();
            const stateChangeSpy = sinon.spy();
            const connection = createConnection.call(
                this,
                { url: 'https://localhost:8443', isHttps: true, allowSelfSigned: false },
                { onMessage: messageSpy, onStateChange: stateChangeSpy }
            );

            connection.startEventSource();

            const deps = connection.eventSource.dependencies;
            expect(connection.eventSource, 'instance of MockEventSource').to.be.an.instanceof(MockEventSource);
            expect(connection.eventSource.url, 'URL ok').to.include('https://localhost:8443/rest/events');
            expect(deps.onOpen, 'onOpen set').to.be.a('function');
            expect(deps.onError, 'onError set').to.be.a('function');
            expect(deps.onMessage, 'onMessage set').to.be.a('function');

            // Simulate open
            await deps.onOpen();
            expect(stateChangeSpy.calledOnceWithExactly('UP'), 'State change called on open').to.be.true;

            stateChangeSpy.resetHistory();

            // Simulate phantom error which should be ignored
            const error = { type: {} };
            await deps.onError(error);
            expect(stateChangeSpy.notCalled, 'Phantom error ignored').to.be.true;
            expect(connection.eventSource.close.notCalled).to.be.true;
            expect(connection.eventSource, 'eventSource not null').to.not.be.null;

            // Simulate message
            const message = { data: 'test' };
            await deps.onMessage(message);
            expect(messageSpy.calledWith({ data: 'test' })).to.be.true;
            expect(stateChangeSpy.notCalled, 'Message did not cause state change').to.be.true;

            await deps.onError({ message: 'No response' });
            expect(stateChangeSpy.calledOnceWithExactly('DOWN'), 'Error caused shutdown').to.be.true;
            expect(fakeSetTimeout.calledOnce, 'setTimeout not called').to.be.false;
            expect(connection.retryTimer, 'retryTimer not set').to.be.null;
        });
    });
});

const { httpRequest } = require('../lib/connectionUtils');

describe('openhabConnection dependency tests', function () {
    it('takes the right defaults if not specified', function () {
        const connection = new OpenhabConnection({});
        const deps = connection.dependencies;
        expect(deps.eventSourceImpl).to.equal(FetchEventSource);
        expect(deps.setTimeoutImpl).to.equal(setTimeout);
        expect(deps.clearTimeoutImpl).to.equal(clearTimeout);
        expect(deps.httpRequest).to.equal(httpRequest);
        expect(deps.now).to.equal(Date.now);
    });
});
