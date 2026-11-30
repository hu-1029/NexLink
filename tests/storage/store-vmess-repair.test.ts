import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StorageManager } from '../../src/main/storage/store';
import { safeBase64Encode } from '../../src/services/parser/base64';
import type { ProfileItem, ProxyNode } from '../../src/shared/types';

describe('StorageManager Shadowrocket VMess 启动自动修复测试', () => {
  it('loadAll() 应原地修复损坏的 Shadowrocket VMess 节点与订阅缓存并写回磁盘', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-vmess-repair-'));
    try {
      const auth = safeBase64Encode('auto:11111111-2222-3333-4444-555555555555@198.51.100.30:8080');
      const rawUri = `vmess://${auth}?path=test-vm-path&remarks=vm-ws-test&obfsParam=www.bing.com&obfs=websocket&udp=1&alterId=0`;

      const brokenNode: ProxyNode = {
        id: 'existing-node-id-001',
        name: 'vm-ws-test',
        type: 'vmess',
        server: '198.51.100.30',
        port: 8080,
        delay: 178,
        downloadSpeed: -1,
        isAlive: true,
        country: '美国',
        countryCode: 'US',
        subscriptionId: 'sub-1',
        rawUri,
        protocolConfig: {
          uuid: 'auto:11111111-2222-3333-4444-555555555555',
          cipher: 'auto',
          network: 'tcp',
          security: 'none',
        },
      };

      const brokenSub: ProfileItem = {
        id: 'sub-1',
        name: 'vm-ws-test',
        type: 'local',
        nodeCount: 1,
        updatedAt: '2026-11-30',
        status: 'ok',
        enabled: true,
        nodes: [{ ...brokenNode }],
      };

      fs.writeFileSync(path.join(tmpDir, 'nodes.json'), JSON.stringify([brokenNode], null, 2), 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'subscriptions.json'), JSON.stringify([brokenSub], null, 2), 'utf8');

      const manager = new StorageManager();
      manager.initialize(tmpDir);
      const data = manager.getData();

      assert.strictEqual(data.nodes.length, 1);
      const fixedNode = data.nodes[0];
      assert.strictEqual(fixedNode.id, 'existing-node-id-001', '应保留原节点 id');
      assert.strictEqual(fixedNode.delay, 178, '应保留已有延迟');
      assert.strictEqual(fixedNode.isAlive, true, '应保留存活状态');
      assert.strictEqual(fixedNode.downloadSpeed, undefined, '应清理失败的 -1 测速标记');

      const fixedCfg = fixedNode.protocolConfig as any;
      assert.strictEqual(fixedCfg.uuid, '11111111-2222-3333-4444-555555555555');
      assert.strictEqual(fixedCfg.network, 'ws');
      assert.strictEqual(fixedCfg.ws.path, '/test-vm-path');
      assert.strictEqual(fixedCfg.ws.headers.Host, 'www.bing.com');

      const fixedSubNodeCfg = data.subscriptions[0].nodes?.[0].protocolConfig as any;
      assert.strictEqual(fixedSubNodeCfg.uuid, '11111111-2222-3333-4444-555555555555');
      assert.strictEqual(fixedSubNodeCfg.network, 'ws');

      // 验证磁盘文件也已完成原子持久化
      const persistedNodes = JSON.parse(fs.readFileSync(path.join(tmpDir, 'nodes.json'), 'utf8'));
      assert.strictEqual(persistedNodes[0].protocolConfig.uuid, '11111111-2222-3333-4444-555555555555');
      assert.strictEqual(persistedNodes[0].protocolConfig.network, 'ws');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
