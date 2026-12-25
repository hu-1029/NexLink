import { createTestRuntime } from '../fixtures/test-runtime';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { buildMihomoConfig } from '../../src/main/core/config-builder';
import { validateMihomoConfig } from '../../src/main/core/config-validator';
import { MOCK_NODES } from '../fixtures/mockData';

const mihomoExe = path.resolve('resources/mihomo/mihomo.exe');

test('Mihomo 核心配置生成与真实预检校验测试', async (t) => {
  const runtimeDir = createTestRuntime();

  await t.test('1. 正确生成包含真实多协议节点的完整 config.yaml', () => {
    const yamlConfig = buildMihomoConfig({
      nodes: MOCK_NODES,
      settings: {
        theme: 'dark',
        systemProxy: false,
        tunMode: false,
        autoLaunch: false,
        silentStart: false,
        mixedPort: 7890,
        apiPort: 9097,
        allowLan: false,
        logLevel: 'info',
      },
      apiSecret: 'test-secret-safe-12345',
    });

    assert.ok(yamlConfig.includes('external-controller: 127.0.0.1:9097'));
    assert.ok(yamlConfig.includes('secret: test-secret-safe-12345'));
    assert.ok(yamlConfig.includes('proxies:'));
    assert.ok(yamlConfig.includes('proxy-groups:'));
    assert.ok(yamlConfig.includes('rules:'));
  });

  await t.test('2. 使用真实 mihomo.exe -t 进行合法配置校验', async () => {
    const configPath = path.join(runtimeDir, 'test_valid_config.yaml');
    const yamlConfig = buildMihomoConfig({
      nodes: MOCK_NODES,
      settings: {
        theme: 'dark',
        systemProxy: false,
        tunMode: false,
        autoLaunch: false,
        silentStart: false,
        mixedPort: 7890,
        apiPort: 9097,
        allowLan: false,
        logLevel: 'info',
      },
      apiSecret: 'valid-secret-999',
    });
    fs.writeFileSync(configPath, yamlConfig, 'utf8');

    const result = await validateMihomoConfig(mihomoExe, configPath, runtimeDir);
    assert.strictEqual(result.valid, true, `校验失败原因: ${result.error}`);
  });

  await t.test('3. 对非法配置（如端口冲突/语法错误）能正确拦截并返回具体错误信息', async () => {
    const invalidConfigPath = path.join(runtimeDir, 'test_invalid_config.yaml');
    // 写入一个代理指向不存在的类型与坏格式
    const brokenYaml = `
mixed-port: not_a_number
rules:
  - BAD_RULE_SYNTAX
`;
    fs.writeFileSync(invalidConfigPath, brokenYaml, 'utf8');

    const result = await validateMihomoConfig(mihomoExe, invalidConfigPath, runtimeDir);
    assert.strictEqual(result.valid, false, '非法配置应被拦截');
    assert.ok(result.error && result.error.length > 0, '应返回具体错误信息');
  });

  await t.test('4. 第三阶段真实解析协议样本注入 Mihomo 配置并通过校验', async () => {
    const { smartParse } = await import('../../src/services/importer/smart-importer');
    const {
      SAMPLE_VMESS_WS,
      SAMPLE_VLESS_REALITY,
      SAMPLE_SS_SIP002,
      SAMPLE_TROJAN_WS,
      SAMPLE_HYSTERIA2_OBFS,
    } = await import('../samples/samples');

    const rawBatch = [
      SAMPLE_VMESS_WS,
      SAMPLE_VLESS_REALITY,
      SAMPLE_SS_SIP002,
      SAMPLE_TROJAN_WS,
      SAMPLE_HYSTERIA2_OBFS,
    ].join('\n');

    const parseResult = smartParse(rawBatch);
    assert.ok(parseResult.success);
    assert.strictEqual(parseResult.nodes.length, 5);

    const configPath = path.join(runtimeDir, 'test_parsed_nodes_config.yaml');
    const yamlConfig = buildMihomoConfig({
      nodes: parseResult.nodes,
      settings: {
        theme: 'dark',
        systemProxy: false,
        tunMode: false,
        autoLaunch: false,
        silentStart: false,
        mixedPort: 7890,
        apiPort: 9097,
        allowLan: false,
        logLevel: 'info',
      },
      apiSecret: 'test-real-samples-secret',
    });
    fs.writeFileSync(configPath, yamlConfig, 'utf8');

    const result = await validateMihomoConfig(mihomoExe, configPath, runtimeDir);
    assert.strictEqual(result.valid, true, `真实解析节点配置校验失败: ${result.error}`);
  });

  await t.test('5. TUN 模式强制开启内置 DNS、启用 strict-route/sniffer 并使用 1500 MTU 且通过 mihomo.exe -t 校验', async () => {
    const configPath = path.join(runtimeDir, 'test_tun_dns_config.yaml');
    const yamlConfig = buildMihomoConfig({
      nodes: MOCK_NODES,
      settings: {
        theme: 'dark',
        systemProxy: false,
        tunMode: true,
        autoLaunch: false,
        silentStart: false,
        mixedPort: 7890,
        apiPort: 9097,
        allowLan: false,
        logLevel: 'info',
        dns: {
          enable: false,
          enhancedMode: 'fake-ip',
        },
      },
      apiSecret: 'test-tun-secret-12345',
    });

    const YAML = (await import('yaml')).default;
    const parsed = YAML.parse(yamlConfig);
    assert.strictEqual(parsed.dns?.enable, true, 'TUN 开启时必须强制开启 dns.enable');
    assert.ok(Array.isArray(parsed.dns?.['proxy-server-nameserver']) && parsed.dns['proxy-server-nameserver'].length > 0);
    assert.strictEqual(parsed.tun?.enable, true);
    assert.strictEqual(parsed.tun?.['strict-route'], true);
    assert.strictEqual(parsed.tun?.mtu, 1500);
    assert.strictEqual(parsed.sniffer?.enable, true);
    assert.ok(Array.isArray(parsed.rules) && parsed.rules.includes('GEOIP,CN,DIRECT,no-resolve'), 'GEOIP,CN 应带 no-resolve 避免海外域名触发 5s fallback DNS 阻塞');

    fs.writeFileSync(configPath, yamlConfig, 'utf8');
    const result = await validateMihomoConfig(mihomoExe, configPath, runtimeDir);
    assert.strictEqual(result.valid, true, `TUN 配置校验失败: ${result.error}`);
  });
});
