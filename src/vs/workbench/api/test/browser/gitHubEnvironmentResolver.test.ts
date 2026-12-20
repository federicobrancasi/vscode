/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { constObservable, observableValue } from '../../../../base/common/observable.js';
import { mock, upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { AgentHostClientConnectionKind } from '../../../../platform/agentHost/common/agentHostTelemetry.js';
import { IAgentHostService, type IAgentConnection } from '../../../../platform/agentHost/common/agentService.js';
import { cloudSandboxAddress, CloudSandboxAuthenticationRequiredError, CloudSandboxRequestError, ICloudSandboxAgentHostService, ICloudSandboxApiService } from '../../../../platform/agentHost/common/cloudSandboxAgentHost.js';
import { GitHubEnvironmentsEnabledSettingId, IMissionControlAvailabilityService, IMissionControlSharingService, type IMissionControlEnvironmentService, type IMissionControlHost } from '../../../../platform/agentHost/common/missionControlEnvironment.js';
import { IRemoteAgentHostEntry, IRemoteAgentHostService, RemoteAgentHostEntryType, RemoteAgentHostsEnabledSettingId } from '../../../../platform/agentHost/common/remoteAgentHostService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../platform/configuration/test/common/testConfigurationService.js';
import { TestInstantiationService } from '../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILogService, NullLogService } from '../../../../platform/log/common/log.js';
import { InMemoryStorageService, IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { NullTelemetryService } from '../../../../platform/telemetry/common/telemetryUtils.js';
import { MissionControlEnvironmentService } from '../../../contrib/chat/browser/remoteAgentHost/missionControlEnvironmentService.js';
import { IAuthenticationService } from '../../../services/authentication/common/authentication.js';
import { IChatEntitlementService } from '../../../services/chat/common/chatEntitlementService.js';
import { resolveGitHubEnvironmentConnection } from '../../browser/gitHubEnvironmentResolver.js';

suite('GitHub environment resolver', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const host: IMissionControlHost = { id: 'env_test', name: 'Computer', kind: 'user-local', status: 'online' };
	const address = cloudSandboxAddress(host.id);

	class Inventory extends mock<IMissionControlEnvironmentService>() {
		override enabled = true;
		override accountKey: string | undefined = undefined;
		override readonly hosts = observableValue<readonly IMissionControlHost[]>(this, []);
		override readonly discoveredOnlineHostIds = observableValue<ReadonlySet<string>>(this, new Set());
		override readonly ownEnvironmentId = observableValue<string | undefined>(this, undefined);
		readonly calls: string[] = [];
		afterRefresh?: () => void;
		afterConnect?: () => void;

		override async initialize() {
			this.calls.push('initialize');
			this.accountKey = 'first';
		}
		override async refresh(_token: CancellationToken) {
			this.calls.push('refresh');
			this.hosts.set([host], undefined);
			this.discoveredOnlineHostIds.set(new Set([host.id]), undefined);
			this.afterRefresh?.();
		}
		override async connect(id: string, _token: CancellationToken) {
			this.calls.push(`connect:${id}`);
			this.afterConnect?.();
		}
	}

	function fixture() {
		const inventory = new Inventory();
		const remote = new class extends mock<IRemoteAgentHostService>() {
			client: IAgentConnection | undefined = upcastPartial<IAgentConnection>({ clientConnectionKind: AgentHostClientConnectionKind.MissionControl });
			entry: IRemoteAgentHostEntry | undefined = {
				name: host.name,
				connection: { type: RemoteAgentHostEntryType.CloudSandbox, address, environmentId: host.id, environmentKind: 'user-local' },
			};
			override getEntryByAddress(key: string) { return key === address ? this.entry : undefined; }
			override getConnection(key: string) {
				inventory.calls.push(`get:${key}`);
				return key === address ? this.client : undefined;
			}
		}();
		return { inventory, remote, resolve: (token = CancellationToken.None) => resolveGitHubEnvironmentConnection(host.id, inventory, remote, token) };
	}

	test('discovers a cold host and retrieves the admitted relay only after connecting', async () => {
		const { inventory, remote, resolve } = fixture();
		const { connection } = await resolve();
		assert.strictEqual(connection, remote.client);
		assert.deepStrictEqual(inventory.calls, ['initialize', 'refresh', `connect:${host.id}`, `get:${address}`]);
	});

	test('does not start discovery when disabled or signed out', async () => {
		const { inventory, resolve } = fixture();
		inventory.enabled = false;
		await assert.rejects(resolve(), /disabled/);
		inventory.enabled = true;
		inventory.initialize = async () => { };
		await assert.rejects(resolve(), /Sign in/);
		assert.deepStrictEqual(inventory.calls, []);
	});

	test('a cached online host or previously admitted relay cannot replace successful discovery', async () => {
		const { inventory, resolve } = fixture();
		inventory.hosts.set([host], undefined);
		inventory.refresh = async () => { };
		await assert.rejects(resolve(), /not online/);
		inventory.discoveredOnlineHostIds.set(new Set([host.id]), undefined);
		inventory.refresh = async () => { throw new CloudSandboxRequestError(403, 'denied'); };
		await assert.rejects(resolve(), /still shared/);
		assert.deepStrictEqual(inventory.calls, ['initialize', 'initialize']);
	});

	const changes: [string, (inventory: Inventory) => void, RegExp][] = [
		['account switch', inventory => { inventory.accountKey = 'second'; }, /account changed/],
		['this computer', inventory => inventory.ownEnvironmentId.set(host.id, undefined), /locally/],
		['host removal', inventory => inventory.hosts.set([], undefined), /still shared/],
		['managed sandbox', inventory => inventory.hosts.set([{ ...host, kind: 'managed-sandbox' }], undefined), /still shared/],
		['offline host', inventory => inventory.hosts.set([{ ...host, status: 'offline' }], undefined), /not online/],
		['discovery withdrawal', inventory => inventory.discoveredOnlineHostIds.set(new Set(), undefined), /not online/],
		['disabled access', inventory => { inventory.enabled = false; }, /disabled/],
	];
	for (const [name, change, message] of changes) {
		test(`rejects ${name} during discovery or connection`, async () => {
			for (const stage of ['afterRefresh', 'afterConnect'] as const) {
				const { inventory, resolve } = fixture();
				inventory[stage] = () => change(inventory);
				await assert.rejects(resolve(), message);
				assert.deepStrictEqual(inventory.calls, stage === 'afterRefresh' ? ['initialize', 'refresh'] : ['initialize', 'refresh', `connect:${host.id}`]);
			}
		});
	}

	test('rejects a tunnel, a stale relay or a missing registration at the expected address', async () => {
		const { remote, resolve } = fixture();
		const client = remote.client;
		remote.client = upcastPartial<IAgentConnection>({ clientConnectionKind: AgentHostClientConnectionKind.DevTunnel });
		await assert.rejects(resolve(), /Reconnect/);
		remote.client = upcastPartial<IAgentConnection>({ ...client, connectionAvailable: constObservable(false) });
		await assert.rejects(resolve(), /Reconnect/);
		remote.client = client;
		remote.entry = undefined;
		await assert.rejects(resolve(), /Reconnect/);
	});

	test('cancels promptly during uninterruptible initialization and never continues to discovery', async () => {
		const { inventory, resolve } = fixture();
		const source = store.add(new CancellationTokenSource());
		const pending = new DeferredPromise<void>();
		inventory.initialize = () => pending.p;
		const result = resolve(source.token);
		source.cancel();
		await assert.rejects(result, isCancellationError);
		await pending.complete();
		assert.deepStrictEqual(inventory.calls, []);
	});

	test('rejects an account switch or authentication failure during initialization', async () => {
		const switched = fixture();
		switched.inventory.accountKey = 'first';
		switched.inventory.initialize = async () => { switched.inventory.accountKey = 'second'; };
		await assert.rejects(switched.resolve(), /account changed/);

		const authRequired = fixture();
		authRequired.inventory.initialize = async () => { throw new CloudSandboxAuthenticationRequiredError(); };
		await assert.rejects(authRequired.resolve(), /Sign in/);

		assert.deepStrictEqual([switched, authRequired].map(item => item.inventory.calls), [[], []]);
	});

	test('distinguishes caller cancellation from internal cancellation during delayed discovery and connection', async () => {
		for (const stage of ['refresh', 'connect'] as const) {
			const { inventory, resolve } = fixture();
			const source = store.add(new CancellationTokenSource());
			const started = new DeferredPromise<void>();
			const pending = new DeferredPromise<void>();
			let observedToken: CancellationToken | undefined;
			const delay = (token: CancellationToken) => {
				observedToken = token;
				started.complete();
				return pending.p;
			};
			if (stage === 'refresh') {
				inventory.refresh = delay;
			} else {
				inventory.connect = (_, token) => delay(token);
			}
			const result = resolve(source.token);
			await started.p;
			source.cancel();
			await assert.rejects(result, isCancellationError);
			await pending.complete();
			assert.deepStrictEqual({
				forwardedCancelled: observedToken?.isCancellationRequested,
				continuedPastStage: stage === 'refresh'
					? inventory.calls.includes(`connect:${host.id}`) || inventory.calls.includes(`get:${address}`)
					: inventory.calls.includes(`get:${address}`),
			}, {
				forwardedCancelled: true,
				continuedPastStage: false,
			});
		}

		for (const stage of ['initialize', 'refresh', 'connect'] as const) {
			const { inventory, resolve } = fixture();
			inventory[stage] = async () => { throw new CancellationError(); };
			await assert.rejects(resolve(), /still shared/);
			assert.strictEqual(inventory.calls.includes(`get:${address}`), false);
		}
	});

	suite('cold admission before workspace startup', () => {
		const firstAccount = JSON.stringify(['github', 'first']);
		const secondAccount = JSON.stringify(['github', 'second']);

		function coldFixture(storage = store.add(new InMemoryStorageService())) {
			const instantiation = store.add(new TestInstantiationService());
			const configuration = new TestConfigurationService({ [RemoteAgentHostsEnabledSettingId]: true, [GitHubEnvironmentsEnabledSettingId]: true });
			store.add(configuration.onDidChangeConfigurationEmitter);
			const accountChanged = store.add(new Emitter<string | undefined>());
			const calls: string[] = [];
			let account: string | undefined = firstAccount;
			const client = upcastPartial<IAgentConnection>({ clientConnectionKind: AgentHostClientConnectionKind.MissionControl });
			let stagedEntry: IRemoteAgentHostEntry | undefined;
			const remote = instantiation.stub(IRemoteAgentHostService, {
				connections: [],
				getEntryByAddress: key => key === address ? stagedEntry : undefined,
				getConnection(key) {
					calls.push('get');
					return stagedEntry && key === address ? client : undefined;
				}
			});
			instantiation.stub(IMissionControlAvailabilityService, { hostPolicy: constObservable(undefined) });
			instantiation.stub(IMissionControlSharingService, { state: constObservable('disabled' as const) });
			instantiation.stub(IStorageService, storage);
			instantiation.stub(IConfigurationService, configuration);
			instantiation.stub(IChatEntitlementService, { onDidChangeSentiment: Event.None, sentiment: { hidden: false } });
			instantiation.stub(ILogService, store.add(new NullLogService()));
			instantiation.stub(IAuthenticationService, { onDidChangeSessions: Event.None });
			instantiation.stub(ITelemetryService, NullTelemetryService);
			const local = instantiation.stub(IAgentHostService, { getMissionControlEnvironmentId: async () => 'own' });
			const api = instantiation.stub(ICloudSandboxApiService, {
				onDidChangeAccount: accountChanged.event,
				getAccountKey: async () => account,
				listEnvironments: async () => { calls.push('list'); return [host]; },
				getEnvironment: async id => ({ id, status: 'online' }),
			});
			const connections = instantiation.stub(ICloudSandboxAgentHostService, {
				async connect(options) {
					calls.push('connect');
					stagedEntry = {
						name: options.name,
						connection: { type: RemoteAgentHostEntryType.CloudSandbox, address, environmentId: options.environmentId, environmentKind: options.environmentKind },
					};
					return address;
				},
				async disconnect() { stagedEntry = undefined; }
			});

			const environments = store.add(instantiation.createInstance(MissionControlEnvironmentService));
			return {
				environments, client, api, local, connections, calls,
				changeAccount: (next: string | undefined) => { account = next; accountChanged.fire(next); },
				resolve: (token = CancellationToken.None) => resolveGitHubEnvironmentConnection(host.id, environments, remote, token),
			};
		}

		test('admits a cold environment without prior workspace startup and rejects cached-only metadata on discovery failure', async () => {
			const storage = store.add(new InMemoryStorageService());
			await coldFixture(storage).environments.refresh(CancellationToken.None);
			const cached = coldFixture(storage);
			cached.api.listEnvironments = async () => { throw new CloudSandboxRequestError(403, 'denied'); };
			await assert.rejects(cached.resolve(), /still shared/);

			const fresh = coldFixture(storage);
			const admitted = await fresh.resolve();
			assert.deepStrictEqual({ admitted: admitted.connection === fresh.client, cached: cached.calls, fresh: fresh.calls },
				{ admitted: true, cached: [], fresh: ['list', 'connect', 'get'] });
		});

		test('the first provider registration can finish cold admission, but not under a different account', async () => {
			for (const announced of [firstAccount, secondAccount]) {
				const context = coldFixture();
				const started = new DeferredPromise<void>();
				const lookup = new DeferredPromise<string | undefined>();
				context.api.getAccountKey = () => {
					started.complete();
					return lookup.p;
				};
				const resolution = context.resolve();
				await started.p;
				context.changeAccount(announced);
				await lookup.complete(firstAccount);
				if (announced === firstAccount) {
					assert.strictEqual((await resolution).connection, context.client);
				} else {
					await assert.rejects(resolution, /still shared/);
					assert.deepStrictEqual(context.calls, []);
				}
			}
		});

		test('cancels promptly while cold admission waits on a delayed authentication provider', async () => {
			const context = coldFixture();
			const lookupStarted = new DeferredPromise<void>();
			const delayedProvider = new DeferredPromise<string | undefined>();
			context.api.getAccountKey = () => {
				lookupStarted.complete();
				return delayedProvider.p;
			};
			const source = store.add(new CancellationTokenSource());

			const result = context.resolve(source.token);
			await lookupStarted.p;
			source.cancel();
			await assert.rejects(result, isCancellationError);
			await delayedProvider.complete(firstAccount);
			await timeout(0);

			assert.deepStrictEqual(context.calls, []);
		});

		for (const stage of ['own ID lookup', 'refresh', 'connect'] as const) {
			test(`fails closed on an account transition during cold ${stage}`, async () => {
				const context = coldFixture();
				const started = new DeferredPromise<void>();
				const inFlight = new DeferredPromise<void>();
				const delay = () => {
					started.complete();
					return inFlight.p;
				};
				if (stage === 'own ID lookup') {
					context.local.getMissionControlEnvironmentId = async () => { await delay(); return 'own'; };
				} else if (stage === 'refresh') {
					context.api.listEnvironments = async () => { await delay(); return [host]; };
				} else {
					context.connections.connect = async () => { await delay(); return address; };
				}

				const rejected = assert.rejects(context.resolve(), /still shared/);
				await started.p;
				context.api.listEnvironments = async () => [{ ...host, id: 'second-host' }];
				context.changeAccount(secondAccount);
				await inFlight.complete();
				await rejected;
				await timeout(0);

				assert.deepStrictEqual({
					account: context.environments.accountKey,
					discovered: [...context.environments.discoveredOnlineHostIds.get()],
					retrieved: context.calls.includes('get'),
				}, { account: secondAccount, discovered: ['second-host'], retrieved: false });
			});
		}
	});
});
