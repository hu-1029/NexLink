import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runElevatedLoopback, parseUwpAppsJsonOutput, UwpToolService } from '../../src/main/services/uwp-tool';
import { TunServiceManager, tunServiceManager, generateServiceCSharpSource } from '../../src/main/network/service-manager';
import { isUwpSid } from '../../src/main/network/uwp-loopback';

function decodeLauncher(encoded: string) {
  const launcher = Buffer.from(encoded, 'base64').toString('utf16le');
  const inner = launcher.match(/'-EncodedCommand','([^']+)'/)?.[1];
  assert.ok(inner);
  assert.ok(encoded.length < 30000 && inner.length < 30000);
  return Buffer.from(inner, 'base64').toString('utf16le');
}

function sidFile(script: string) {
  const encoded = script.match(/FromBase64String\('([^']+)'\)/)?.[1];
  assert.ok(encoded);
  return Buffer.from(encoded, 'base64').toString('utf8');
}

const apps = Array.from({ length: 1000 }, (_, i) =>
  'S-1-15-2-1234567890-3234567890-2234567890-1234567890-2234567890-1234567890-' + (1000000000 + i)
);

test('批量豁免与手动保存只提权一次，大列表不进入命令行，清空前校验数据', async () => {
  for (const count of [1, 83, 111, 1000]) {
    const sids = apps.slice(0, count);
    const action = count === 83 ? 'clear-and-add' : 'add-only';
    let file = '';
    let launches = 0;
    await runElevatedLoopback(action, sids, async (encoded) => {
      launches++;
      const script = decodeLauncher(encoded);
      assert.ok(!script.includes(sids[0]));
      file = sidFile(script);
      const data = readFileSync(file, 'utf8');
      assert.deepEqual(data.split('\n'), sids);
      const hash = createHash('sha256').update(data).digest('hex');
      assert.ok(script.includes(hash));
      const clear = script.indexOf('LoopbackExempt -c');
      const add = script.indexOf('LoopbackExempt -a');
      assert.ok(add > script.indexOf(hash));
      if (action === 'clear-and-add') {
        assert.ok(clear > script.indexOf(hash) && clear < add);
      } else {
        assert.equal(clear, -1);
      }
    });
    assert.equal(launches, 1);
    assert.equal(existsSync(file), false);
  }
});

test('提权失败后删除临时 SID 文件并返回错误', async () => {
  let file = '';
  await assert.rejects(runElevatedLoopback('clear-and-add', apps, async (encoded) => {
    file = sidFile(decodeLauncher(encoded));
    assert.ok(existsSync(file));
    throw new Error('cancelled');
  }), /cancelled/);
  assert.equal(existsSync(file), false);
});

test('空列表仅在清空或保存时执行清空操作，不读文件', async () => {
  await runElevatedLoopback('add-only', [], async () => assert.fail('无需提权'));
  for (const action of ['clear-only', 'clear-and-add'] as const) {
    let script = '';
    await runElevatedLoopback(action, [], async (encoded) => {
      script = decodeLauncher(encoded);
    });
    assert.match(script, /LoopbackExempt -c/);
    assert.doesNotMatch(script, /ReadAllBytes|LoopbackExempt -a/);
  }
});

test('只展示可保存的 AppContainer SID', () => {
  const data = [apps[0], 'S-1-15-2-invalid'].map(sid => ({ sid, moniker: 'Example' }));
  assert.deepEqual(parseUwpAppsJsonOutput(JSON.stringify(data), new Set()).map(a => a.sid), [apps[0]]);
  assert.equal(isUwpSid('S-1-15-2-1-2-3-4-5-6-4294967296'), false);
  assert.equal(isUwpSid('S-1-15-2-1-2-3-4-5-6-4294967295'), true);
});

test('新服务仅在鉴权后接受回环豁免操作，服务端不拼接命令行', () => {
  const cs = generateServiceCSharpSource();
  const auth = cs.indexOf('!ConstantTimeEquals(token, _authToken)');
  const route = cs.indexOf('req.HttpMethod == "POST" && path == "/uwp-loopback"');
  assert.ok(auth >= 0 && route > auth);
  assert.match(cs, /uwpLoopback = true/);
  assert.ok(cs.indexOf('UwpLoopback.TryApply(data)') > route);
  const handler = cs.slice(cs.indexOf('internal static class UwpLoopback'));
  assert.match(handler, /NetworkIsolationSetAppContainerConfig/);
  assert.doesNotMatch(handler, /Process\.Start|PowerShell|CheckNetIsolation/i);
});

test('没有令牌、服务未就绪或旧版服务不支持时，交给原有授权流程', async (t) => {
  const mgr = new TunServiceManager();
  const token = t.mock.method(mgr as any, 'readToken', () => '');
  const status = t.mock.method(mgr, 'getServiceStatus', async () => ({ installed: false, reachable: false }));
  assert.equal(await mgr.tryUwpLoopback('clear-only', []), false);
  assert.equal(status.mock.callCount(), 0);
  token.mock.mockImplementation(() => 'a'.repeat(64));
  assert.equal(await mgr.tryUwpLoopback('clear-only', []), false);
  status.mock.mockImplementation(async () => ({ installed: true, running: true, reachable: true, version: '1.1.0' }));
  assert.equal(await mgr.tryUwpLoopback('add-only', apps), false);
});

test('服务拒绝或写入超时后不重复执行，明确返回 404 时允许回退', async (t) => {
  const mgr = new TunServiceManager();
  t.mock.method(mgr as any, 'readToken', () => 'a'.repeat(64));
  t.mock.method(mgr, 'getServiceStatus', async () => ({ reachable: true, uwpLoopback: true }));
  const request = t.mock.method(mgr as any, 'request', async () => { throw new Error('timeout'); });
  await assert.rejects(mgr.tryUwpLoopback('clear-and-add', apps), /timeout/);
  request.mock.mockImplementation(async () => { throw Object.assign(new Error('denied'), { status: 403 }); });
  await assert.rejects(mgr.tryUwpLoopback('clear-only', []), /denied/);
  request.mock.mockImplementation(async () => { throw Object.assign(new Error('missing'), { status: 404 }); });
  assert.equal(await mgr.tryUwpLoopback('add-only', apps), false);
  assert.equal(request.mock.callCount(), 3);
});

test('普通权限下三种操作均走带令牌的服务接口，不依赖 TUN 或核心运行', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const svc = new UwpToolService();
  const sids = apps.slice(0, 111);
  t.mock.method(svc, 'getUwpApps', async () => sids.map(sid => ({ sid })));
  const token = 'b'.repeat(64);
  t.mock.method(tunServiceManager as any, 'readToken', () => token);
  const writes: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('X-NexLink-Token'), token);
    if (init.method === 'GET') {
      assert.equal(new URL(url).pathname, '/ping');
      return Response.json({ ok: true, coreRunning: false, uwpLoopback: true });
    }
    assert.equal(init.method, 'POST');
    assert.equal(new URL(url).pathname, '/uwp-loopback');
    writes.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  assert.equal((await svc.exemptAll()).count, 111);
  assert.equal((await svc.saveExemptions(sids.slice(0, 83))).count, 83);
  assert.equal((await svc.clearAll()).success, true);
  assert.equal((await svc.saveExemptions([sids[0], 'bad'])).success, false);
  assert.deepEqual(writes, [
    { action: 'add-only', sids },
    { action: 'clear-and-add', sids: sids.slice(0, 83) },
    { action: 'clear-only', sids: [] },
  ]);
});
