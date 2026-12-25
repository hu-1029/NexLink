import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SubscriptionsPage } from '../../src/renderer/pages/subscriptions/SubscriptionsPage';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';
import { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { tunServiceManager } from '../../src/main/network/service-manager';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { PAUSED_AUTO, PROXY_GROUP_SELECT } from '../../src/shared/constants';
import type { ProxyNode } from '../../src/shared/types';
import { isolateCoreNetwork } from '../fixtures/isolate-core-network';
import { allocateFreePort } from '../fixtures/test-runtime';

function node(id: string, port: number): ProxyNode {
  return { id: id + port, name: id + port, type: 'http', server: '192.0.2.1', port, subscriptionId: id };
}

function setup(t: TestContext, ids = ['A']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-apply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  store.saveSubscriptions(ids.map(id => ({
    id, name: id, url: 'https://example.org/' + id, type: 'remote', status: 'ok', enabled: true,
    updatedAt: '上次更新', lastUpdateAt: 123, nodeCount: 1, nodes: [node(id, 1000)], userInfo: { download: 1 },
  })));
  store.saveNodes(ids.map(id => node(id, 1000)));
  store.saveState({ activeNodeId: 'A1000', selectedNodeName: 'A1000' });
  const calls: string[][] = [];
  const fetched: string[] = [];
  const core = {
    getStatus: () => ({ running: true }),
    apply: async (): Promise<{ success: boolean; error?: string }> => ({ success: false, error: '配置预检失败' }),
    hotReloadOrRestart: async ({ nodes }: { nodes: ProxyNode[] }) => {
      calls.push(nodes.map(n => n.id));
      return core.apply();
    },
  };
  const manager = new SubscriptionManager(store, core as unknown as MihomoProcessManager, async sub => {
    assert.ok(typeof sub !== 'string');
    fetched.push(sub.id);
    if (sub.id === 'C') return { success: false, nodes: [], error: '节点解析失败', failureStage: 'parse' };
    return { success: true, nodes: [node(sub.id, 2000)], userInfo: { download: 2 } };
  });
  return { manager, dir, store, core, calls, fetched };
}

for (const failure of ['预检失败', '热重载拒绝', '异常']) {
  test('F05 单源' + failure + '保留节点、选中状态和流量，重试一次且不重新拉取', async t => {
    const { manager, dir, store, core, calls, fetched } = setup(t);
    core.apply = async () => {
      assert.equal(store.getSubscriptions()[0].status, 'applying');
      assert.equal(store.getNodes()[0].id, 'A1000');
      if (failure === '异常') throw new Error('连接中断');
      return { success: false, error: failure };
    };
    const result = await manager.updateSubscription('A');
    assert.equal(result.success, false);
    assert.match(result.error!, /应用失败/);
    const saved = new StorageManager(dir);
    const record = saved.getSubscriptions()[0];
    assert.equal(record.status, 'error');
    assert.equal(record.failureStage, 'apply');
    assert.match(record.errorMessage!, new RegExp(failure === '异常' ? '连接中断' : failure));
    assert.equal(record.nodes?.[0].id, 'A1000');
    assert.equal(record.userInfo?.download, 1);
    assert.equal(record.lastUpdateAt, 123);
    assert.equal(saved.getNodes()[0].id, 'A1000');
    assert.equal(saved.getState().activeNodeId, 'A1000');
    core.apply = async () => ({ success: true });
    const results = await Promise.all([manager.retryApply(), manager.retryApply()]);
    assert.ok(results.every(r => r.success));
    assert.deepEqual(calls, [['A2000'], ['A2000']]);
    assert.deepEqual(fetched, ['A']);
    const applied = new StorageManager(dir);
    assert.equal(applied.getSubscriptions()[0].status, 'ok');
    assert.equal(applied.getSubscriptions()[0].userInfo?.download, 2);
    assert.ok(applied.getSubscriptions()[0].lastAppliedAt);
    assert.equal(applied.getState().activeNodeId, 'A2000');
    assert.equal(applied.getNodes()[0].id, 'A2000');
  });
}

test('F05 批量失败区分解析和应用，恢复后合并重试，只提交成功解析的订阅', async t => {
  const { manager, store, calls, core, fetched } = setup(t, ['A', 'B', 'C']);
  const result = await manager.updateAllSubscriptions();
  assert.equal(result.success, false);
  assert.deepEqual(store.getSubscriptions().map(s => s.failureStage), ['apply', 'apply', 'parse']);
  assert.deepEqual(store.getNodes().map(n => n.id), ['A1000', 'B1000', 'C1000']);
  core.apply = async () => ({ success: true });
  assert.equal((await manager.retryApply()).success, true);
  assert.deepEqual(store.getSubscriptions().map(s => s.status), ['ok', 'ok', 'error']);
  assert.deepEqual(store.getNodes().map(n => n.id), ['A2000', 'B2000', 'C1000']);
  assert.deepEqual(calls, [['A2000', 'B2000', 'C1000'], ['A2000', 'B2000', 'C1000']]);
  assert.equal(fetched.length, 3);
});

test('F05 批量与手动刷新共用下载时，批量收尾不得自动重试已失败的配置', async t => {
  const { store, core, calls } = setup(t, ['A', 'B']);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const manager = new SubscriptionManager(store, core as unknown as MihomoProcessManager, async sub => {
    assert.ok(typeof sub !== 'string');
    if (sub.id === 'B') {
      await wait;
      return { success: false, nodes: [], error: '下载失败' };
    }
    return { success: true, nodes: [node(sub.id, 2000)] };
  });
  const batch = manager.updateAllSubscriptions();
  assert.equal((await manager.updateSubscription('A')).success, false);
  release();
  assert.equal((await batch).success, false);
  assert.equal(calls.length, 1);
  assert.deepEqual(store.getSubscriptions().map(s => s.failureStage), ['apply', 'fetch']);
});

test('F05 修改来源或删除后不能重试过期配置', async t => {
  const { manager, calls, store } = setup(t, ['A', 'B']);
  await manager.updateAllSubscriptions();
  await manager.editSubscription({ id: 'A', name: 'A', url: 'https://example.org/new' });
  await manager.deleteSubscription('B');
  const before = calls.length;
  assert.equal((await manager.retryApply()).success, false);
  assert.equal(calls.length, before);
  assert.equal(store.getSubscriptions()[0].status, 'pending');
});

test('F05 内核应用期间切换来源，迟到的确认不能提交旧节点', async t => {
  const { manager, core, store, calls } = setup(t);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  core.apply = async () => { notify(); await wait; return { success: true }; };
  const updating = manager.updateSubscription('A');
  await started;
  await manager.editSubscription({ id: 'A', name: 'new', url: 'https://example.org/new' });
  release();
  assert.equal((await updating).success, false);
  assert.deepEqual(calls, [['A2000'], ['A1000']]);
  assert.equal(store.getNodes()[0].id, 'A1000');
  assert.equal(store.getSubscriptions()[0].status, 'pending');
});

test('F05 订阅页展示未应用和重试入口，成功后移除提示', async t => {
  const { manager, store, core } = setup(t);
  // React 服务端渲染使用 Zustand 初始快照。
  const initial = useProfileStore.getInitialState();
  const old = initial.subscriptions;
  t.after(() => { initial.subscriptions = old; });
  await manager.updateSubscription('A');
  initial.subscriptions = store.getSubscriptions();
  const failed = renderToStaticMarkup(createElement(SubscriptionsPage));
  assert.match(failed, /未应用/);
  assert.match(failed, /已下载，应用失败/);
  assert.match(failed, /重试应用/);
  core.apply = async () => ({ success: true });
  await manager.retryApply();
  initial.subscriptions = store.getSubscriptions();
  const success = renderToStaticMarkup(createElement(SubscriptionsPage));
  assert.doesNotMatch(success, /重试应用|应用失败|未应用/);
  assert.match(success, /正常/);
});

test('F05 真实 Mihomo 预检，模拟 API 拒绝后保留配置文件，重试相同配置仍会下发', async t => {
  const resources = path.resolve('resources');
  if (process.platform !== 'win32' || !['mihomo/mihomo.exe', 'rules/geosite.dat', 'rules/geoip.metadb']
    .every(file => fs.existsSync(path.join(resources, file)))) {
    return t.skip('需要本机 Windows 内核与规则文件');
  }
  const { dir, store } = setup(t);
  const core = new MihomoProcessManager();
  core.initialize(dir, resources);
  const file = path.join(dir, 'runtime', 'config.yaml');
  fs.writeFileSync(file, 'mode: rule\n');
  const sent: string[] = [];
  let restarts = 0;
  Object.assign(core, {
    currentStatus: { ...core.getStatus(), running: true, state: 'running' },
    tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }),
    restartInternal: async () => { restarts++; return { success: false }; },
    apiClient: {
      reloadConfigs: async (candidate: string) => {
        sent.push(fs.readFileSync(candidate, 'utf8'));
        return sent.length > 1;
      },
      selectProxy: async () => true,
      startTrafficStream: () => () => {},
      startLogStream: () => () => {},
    },
  });
  const manager = new SubscriptionManager(store, core, async () => ({ success: true, nodes: [node('A', 2000)] }));
  store.saveSettings({ customRules: ['INVALID-RULE,example.org,DIRECT'] });
  assert.equal((await manager.updateSubscription('A')).success, false);
  assert.equal(sent.length, 0);
  assert.match(store.getSubscriptions()[0].errorMessage!, /预检失败/);
  assert.ok(!store.getSubscriptions()[0].errorMessage!.includes(dir));
  assert.equal(fs.readFileSync(file, 'utf8'), 'mode: rule\n');
  store.saveSettings({ customRules: [] });
  assert.equal((await manager.retryApply()).success, false);
  assert.equal(sent.length, 1, store.getSubscriptions()[0].errorMessage);
  assert.equal(fs.readFileSync(file, 'utf8'), 'mode: rule\n');
  assert.equal(fs.existsSync(path.join(dir, 'runtime', 'config.pending.yaml')), false);
  assert.equal((await manager.retryApply()).success, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.equal(fs.readFileSync(file, 'utf8'), sent[1]);
  assert.equal(restarts, 0);

  // 服务分支只操作模拟的锁定目录接口，不调用系统安装的服务。
  const lockedCopies: string[] = [];
  t.mock.method(tunServiceManager, 'reloadCoreViaService', async (content: string) => {
    lockedCopies.push(content);
    return { ok: true, lockedConfigPath: 'locked-config' };
  });
  Object.assign(core, {
    runMode: 'service',
    apiClient: { reloadConfigs: async () => { throw new Error('服务重载被拒绝'); } },
  });
  const rejected = await core.hotReloadOrRestart({
    nodes: [node('A', 3000)], settings: store.getSettings(), preserveRunning: true,
  });
  assert.equal(rejected.success, false);
  assert.equal(lockedCopies.length, 2);
  assert.equal(lockedCopies[1], sent[1]);
  assert.equal(fs.readFileSync(file, 'utf8'), sent[1]);
  assert.equal(restarts, 0);
});

test('F05 热重载后任意策略组选路失败均回滚配置与原出站，保留重试且不覆盖基线', async t => {
  const { dir, store } = setup(t);
  const core = new MihomoProcessManager();
  core.initialize(dir, path.resolve('resources'));
  const file = path.join(dir, 'runtime', 'config.yaml');
  const previousYaml = 'previous-confirmed-config\n';
  fs.writeFileSync(file, previousYaml, 'utf8');
  store.saveState({ outboundMode: 'node', activeNodeId: 'A1000', selectedNodeName: 'A1000' });

  const groupState: Record<string, string> = { [PROXY_GROUP_SELECT]: 'A1000', GLOBAL: 'A1000' };
  const reloaded: string[] = [];
  let rejectGroup: string | undefined = 'GLOBAL';
  let reloadCalls = 0;

  Object.assign(core, {
    currentStatus: { ...core.getStatus(), running: true, state: 'running', mode: 'rule', tunActive: false },
    tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }),
    apiClient: {
      reloadConfigs: async (cfgPath: string) => {
        reloadCalls++;
        reloaded.push(fs.readFileSync(cfgPath, 'utf8'));
        groupState.GLOBAL = 'DIRECT';
        return true;
      },
      getProxyGroup: async (group: string) => ({ now: groupState[group] }),
      selectProxy: async (group: string, name: string) => {
        if (rejectGroup === group && name === 'A2000') {
          if (group === 'GLOBAL') throw new Error('HTTP 400');
          return false;
        }
        groupState[group] = name;
        return true;
      },
      startTrafficStream: () => () => {},
      startLogStream: () => () => {},
    },
  });

  const manager = new SubscriptionManager(store, core, async () => ({
    success: true,
    nodes: [node('A', 2000)],
    userInfo: { download: 2 },
  }));

  // 先模拟 GLOBAL 抛错：必须回滚旧配置并恢复两个策略组
  assert.equal((await manager.updateSubscription('A')).success, false);
  assert.equal(store.getSubscriptions()[0].status, 'error');
  assert.equal(store.getSubscriptions()[0].failureStage, 'apply');
  assert.equal(store.getSubscriptions()[0].canRetryApply, true);
  assert.equal(store.getNodes()[0].id, 'A1000');
  assert.equal(fs.readFileSync(file, 'utf8'), previousYaml);
  assert.deepEqual(groupState, { [PROXY_GROUP_SELECT]: 'A1000', GLOBAL: 'A1000' });
  assert.equal(reloadCalls, 2);
  assert.equal(reloaded[1], previousYaml);

  // 再模拟主选择组返回 false，然后恢复正常重试成功
  rejectGroup = PROXY_GROUP_SELECT;
  assert.equal((await manager.retryApply()).success, false);
  assert.equal(fs.readFileSync(file, 'utf8'), previousYaml);
  assert.deepEqual(groupState, { [PROXY_GROUP_SELECT]: 'A1000', GLOBAL: 'A1000' });

  rejectGroup = undefined;
  assert.equal((await manager.retryApply()).success, true);
  assert.equal(store.getSubscriptions()[0].status, 'ok');
  assert.equal(store.getNodes()[0].id, 'A2000');
  assert.deepEqual(groupState, { [PROXY_GROUP_SELECT]: 'A2000', GLOBAL: 'A2000' });
  assert.notEqual(fs.readFileSync(file, 'utf8'), previousYaml);
});

test('F05 服务模式选路失败时恢复锁定目录旧配置与原出站', async t => {
  const { dir, store } = setup(t);
  const core = new MihomoProcessManager();
  core.initialize(dir, path.resolve('resources'));
  const file = path.join(dir, 'runtime', 'config.yaml');
  const previousYaml = 'service-previous-config\n';
  fs.writeFileSync(file, previousYaml, 'utf8');

  const lockedCopies: string[] = [];
  const reloadArgs: string[] = [];
  const groupState: Record<string, string> = { [PROXY_GROUP_SELECT]: 'A1000', GLOBAL: 'A1000' };
  t.mock.method(tunServiceManager, 'reloadCoreViaService', async (content: string) => {
    lockedCopies.push(content);
    return { ok: true, lockedConfigPath: `locked-${lockedCopies.length}` };
  });
  Object.assign(core, {
    runMode: 'service',
    currentStatus: { ...core.getStatus(), running: true, state: 'running', mode: 'rule', tunActive: false },
    tunPrereqCheckHook: async () => ({ serviceReady: true, isAdmin: false, driverOk: true }),
    apiClient: {
      reloadConfigs: async (cfgPath: string) => {
        reloadArgs.push(cfgPath);
        groupState.GLOBAL = 'DIRECT';
        return true;
      },
      getProxyGroup: async (group: string) => ({ now: groupState[group] }),
      selectProxy: async (group: string, name: string) => {
        if (group === 'GLOBAL' && name === 'A2000') return false;
        groupState[group] = name;
        return true;
      },
      startTrafficStream: () => () => {},
      startLogStream: () => () => {},
    },
  });

  const res = await core.hotReloadOrRestart({
    nodes: [node('A', 2000)],
    settings: store.getSettings(),
    selectedNodeName: 'A2000',
    preserveRunning: true,
  });
  assert.equal(res.success, false);
  assert.equal(lockedCopies.length, 2);
  assert.equal(lockedCopies[1], previousYaml);
  assert.deepEqual(reloadArgs, ['locked-1', 'locked-2']);
  assert.equal(fs.readFileSync(file, 'utf8'), previousYaml);
  assert.deepEqual(groupState, { [PROXY_GROUP_SELECT]: 'A1000', GLOBAL: 'A1000' });
});

test('F05 旧服务 404 时粘贴 VLESS、刷新及回滚均不重启真实核心，原连接继续收发', { timeout: 45000 }, async t => {
  isolateCoreNetwork();
  const { dir, store } = setup(t);
  const core = new MihomoProcessManager();
  const echo = net.createServer(socket => socket.pipe(socket));
  const tunnel = new net.Socket();
  try {
    core.initialize(dir, path.resolve('resources'));
    Object.assign(core, { tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }) });
    const mixedPort = await allocateFreePort();
    const apiPort = await allocateFreePort([mixedPort]);
    store.saveSettings({ mixedPort, apiPort, allowLan: false, systemProxy: false, tunMode: false,
      mode: 'rule', dns: { enable: false }, customRules: ['IP-CIDR,127.0.0.0/8,DIRECT,no-resolve'] });
    store.saveState({ outboundMode: 'node', activeNodeId: 'A1000', selectedNodeName: 'A1000' });
    const started = await core.start({ nodes: store.getNodes(), settings: store.getSettings(), selectedNodeName: 'A1000' });
    assert.ok(started.success, started.error);
    const api = core.getApiClient();
    const readBoth = () => Promise.all([PROXY_GROUP_SELECT, 'GLOBAL'].map(async g => (await api.getProxyGroup(g)).now));
    echo.listen(0, '127.0.0.1');
    await once(echo, 'listening');
    const target = (echo.address() as net.AddressInfo).port;
    tunnel.connect(core.getStatus().mixedPort!, '127.0.0.1');
    await once(tunnel, 'connect');
    const exchange = async (text: string) => {
      const next = once(tunnel, 'data', { signal: AbortSignal.timeout(3000) });
      tunnel.write(text);
      return (await next)[0].toString();
    };
    assert.match(await exchange(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\n\r\n`), /HTTP\/1\.1 200/);
    assert.equal(await exchange('before'), 'before');

    // 只模拟托管服务的响应，预检、配置下发、两组读回与连接均使用隔离的真实子进程。
    let status = 404;
    let restarts = 0;
    let pathLoads = 0;
    t.mock.method(tunServiceManager, 'reloadCoreViaService', async () => ({
      ok: false, unsupported: status === 404, statusCode: status, error: 'service HTTP ' + status,
    }));
    t.mock.method(api, 'reloadConfigs', async () => { pathLoads++; return false; });
    Object.assign(core, {
      runMode: 'service',
      restartInternal: async () => { restarts++; return { success: false }; },
      tunPrereqCheckHook: async () => ({ serviceReady: true, isAdmin: false, driverOk: true }),
    });
    const manager = new SubscriptionManager(store, core);
    const rawContent = 'vless://11111111-2222-4333-8444-555555555555@192.0.2.2:443?security=tls&type=ws&path=%2Fws&sni=example.org#WS-TLS';
    const added = await manager.addSubscription({ type: 'local', name: '本地粘贴', rawContent });
    assert.equal(added.status, 'ok', added.errorMessage);
    assert.equal(added.nodeCount, 1);
    assert.ok((await api.getProxyGroup(PROXY_GROUP_SELECT)).all?.includes('WS-TLS'));
    assert.deepEqual(await readBoth(), ['A1000', 'A1000']);
    assert.equal(await exchange('added'), 'added');

    const next = rawContent.replace('#WS-TLS', '#Next').replace('192.0.2.2', '192.0.2.3');
    store.saveSubscriptions(store.getSubscriptions().map(s => s.id === added.id ? { ...s, rawContent: next } : s));
    const previous = core.getRuntimeConfig();
    status = 403;
    assert.equal((await manager.updateSubscription(added.id)).success, false);
    assert.equal(core.getRuntimeConfig(), previous);
    assert.ok(!(await api.getProxyGroup(PROXY_GROUP_SELECT)).all?.includes('Next'));
    status = 404;
    const select = api.selectProxy.bind(api);
    let reject = true;
    t.mock.method(api, 'selectProxy', async (group: string, name: string) => {
      if (group === 'GLOBAL' && reject) { reject = false; return false; }
      return select(group, name);
    });
    assert.equal((await manager.retryApply()).success, false);
    assert.equal(reject, false);
    assert.equal(core.getRuntimeConfig(), previous);
    assert.ok((await api.getProxyGroup(PROXY_GROUP_SELECT)).all?.includes('WS-TLS'));
    assert.deepEqual(await readBoth(), ['A1000', 'A1000']);
    assert.equal(await exchange('rollback'), 'rollback');
    assert.equal((await manager.retryApply()).success, true);
    assert.ok((await api.getProxyGroup(PROXY_GROUP_SELECT)).all?.includes('Next'));
    assert.deepEqual(await readBoth(), ['A1000', 'A1000']);
    assert.equal(await exchange('applied'), 'applied');
    assert.equal(pathLoads, 0);
    assert.equal(restarts, 0);
  } finally {
    tunnel.destroy();
    echo.close();
    Object.assign(core, { runMode: 'sidecar' });
    await core.stop();
  }
});

test('F02+F05 真实内核下限定 A 的节点不可转换时拒绝提交，不落到 B 或 DIRECT，停用后暂停', async t => {
  const resources = path.resolve('resources');
  if (process.platform !== 'win32' || !['mihomo/mihomo.exe', 'rules/geosite.dat', 'rules/geoip.metadb']
    .every(file => fs.existsSync(path.join(resources, file)))) {
    return t.skip('需要本机 Windows 内核与规则文件');
  }
  isolateCoreNetwork();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f02-f05-'));
  const store = new StorageManager(dir);
  const core = new MihomoProcessManager();
  try {
    core.initialize(dir, resources);
    Object.assign(core, { tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }) });
    const mixedPort = await allocateFreePort();
    const apiPort = await allocateFreePort([mixedPort]);
    store.saveSettings({ mixedPort, apiPort, allowLan: false, systemProxy: false, tunMode: false, mode: 'rule', dns: { enable: false } });
    const subs = ['A', 'B'].map((id, i) => ({
      id, name: id, type: 'local' as const, enabled: true, status: 'ok' as const, nodeCount: 1, updatedAt: '',
      nodes: [{ id: `${id}-ok`, name: id, type: 'http' as const, server: '127.0.0.1', port: 1 + i, subscriptionId: id }],
    }));
    const nodes = subs.flatMap(s => s.nodes);
    store.saveSubscriptions(subs);
    store.saveNodes(nodes);
    store.saveState({ outboundMode: 'auto', activeNodeId: 'A-ok', selectedNodeName: 'A', autoScopeSubId: 'A' });
    const started = await core.start({ nodes, settings: store.getSettings(), selectedNodeName: 'A' });
    assert.ok(started.success, started.error);
    const api = core.getApiClient();
    const readBoth = () => Promise.all([PROXY_GROUP_SELECT, 'GLOBAL'].map(async g => (await api.getProxyGroup(g)).now));
    assert.deepEqual(await readBoth(), ['A', 'A']);

    const manager = new SubscriptionManager(store, core, async sub => ({
      success: true,
      nodes: [{
        id: 'A-bad-vmess',
        name: 'A',
        type: 'vmess',
        server: '127.0.0.1',
        port: 1,
        subscriptionId: typeof sub === 'string' ? 'A' : sub.id,
      }],
    }));

    const refresh = await manager.updateSubscription('A');
    assert.equal(refresh.success, false);
    assert.equal(store.getSubscriptions()[0].status, 'error');
    assert.equal(store.getSubscriptions()[0].failureStage, 'apply');
    assert.equal(store.getSubscriptions()[0].canRetryApply, true);
    assert.deepEqual(await readBoth(), ['A', 'A']);
    assert.equal(store.getState().activeNodeId, 'A-ok');

    const retry = await manager.retryApply();
    assert.equal(retry.success, false);
    assert.deepEqual(await readBoth(), ['A', 'A']);

    // 直接调用 hotReloadOrRestart 也必须拒绝被跳过且无法生成的目标出站
    const directReload = await core.hotReloadOrRestart({
      nodes: [
        { id: 'A-bad-vmess', name: 'A', type: 'vmess', server: '127.0.0.1', port: 1, subscriptionId: 'A' },
        nodes[1],
      ],
      settings: store.getSettings(),
      selectedNodeName: 'A',
      preserveRunning: true,
    });
    assert.equal(directReload.success, false);
    assert.match(directReload.error || '', /缺少必需的 uuid/);
    assert.deepEqual(await readBoth(), ['A', 'A']);

    await manager.toggleSubscription('A');
    assert.equal(store.getState().activeNodeId, '');
    assert.deepEqual(await readBoth(), [PAUSED_AUTO, PAUSED_AUTO]);
  } finally {
    await core.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
