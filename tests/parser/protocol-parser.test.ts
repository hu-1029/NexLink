/**
 * NexLink 阶段三：多协议与订阅解析引擎核心单元测试
 * 运行方式: node --experimental-strip-types tests/parser/protocol-parser.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isLikelyBase64, safeBase64Decode, safeBase64Encode } from '../../src/services/parser/base64';
import {
  parseVmess,
  parseVless,
  parseShadowsocks,
  parseShadowsocksR,
  parseTrojan,
  parseHysteria,
  parseHysteria2,
  parseTuic,
  parseWireGuard,
  parseAnyTls,
  parseSnell,
  parseSsh,
  parseMieru,
  parseSocks5,
  parseHttpProxy,
  parseSingleUri,
} from '../../src/services/parser/protocol-uri';
import { parseClashYaml } from '../../src/services/converter/clash-parser';
import { parseJsonConfig } from '../../src/services/converter/json-parser';
import { proxyNodeToMihomo } from '../../src/services/converter/mihomo-generator';
import {
  nodesToMihomoYaml,
  nodesToShareUris,
  nodeToMihomoYaml,
  nodeToShareUri,
} from '../../src/services/converter/uri-serializer';
import { buildMihomoConfig } from '../../src/main/core/config-builder';
import { validateMihomoConfig } from '../../src/main/core/config-validator';
import { DEFAULT_SETTINGS } from '../../src/main/storage/store';
import { deduplicateNodes } from '../../src/services/node/dedup';
import { smartParse } from '../../src/services/importer/smart-importer';

import {
  SAMPLE_VMESS_WS,
  SAMPLE_VLESS_REALITY,
  SAMPLE_USER_VLESS_REALITY_BASE64,
  SAMPLE_CF_WORKER_VLESS_WS_TLS,
  SAMPLE_CF_CLEAN_IP_VLESS_REALITY,
  SAMPLE_VLESS_GRPC,
  SAMPLE_SS_SIP002,
  SAMPLE_SS_2022,
  SAMPLE_SS_PLUGIN,
  SAMPLE_TROJAN_WS,
  SAMPLE_HYSTERIA2_OBFS,
  SAMPLE_TUIC_V5,
  SAMPLE_WIREGUARD,
  SAMPLE_BASE64_SUBSCRIPTION,
  SAMPLE_CLASH_YAML,
  SAMPLE_SINGBOX_JSON,
} from '../samples/samples';

describe('1. Base64 检测与解码测试', () => {
  it('应当正确编解码包含中文字符与特殊符号的字符串', () => {
    const raw = '🇭🇰 香港 01 | 极速专线 [IPLX-Reality] & 特殊符号';
    const encoded = safeBase64Encode(raw);
    const decoded = safeBase64Decode(encoded);
    assert.strictEqual(decoded, raw);
  });

  it('应当正确处理 URL-Safe Base64 与缺失 padding 的情况', () => {
    const raw = 'test-url-safe-string_123';
    const encoded = safeBase64Encode(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    const decoded = safeBase64Decode(encoded);
    assert.strictEqual(decoded, raw);
  });

  it('应当自动识别 Base64 订阅数据块', () => {
    assert.strictEqual(isLikelyBase64(SAMPLE_BASE64_SUBSCRIPTION), true);
    assert.strictEqual(isLikelyBase64('vmess://something'), false);
    assert.strictEqual(isLikelyBase64('proxies:\n  - name: test'), false);
  });
});

describe('2. VMess 协议解析测试', () => {
  it('应当正确解析标准 v2rayN JSON Base64 格式的 VMess 节点', () => {
    const node = parseVmess(SAMPLE_VMESS_WS);
    assert.strictEqual(node.type, 'vmess');
    assert.strictEqual(node.server, 'hk.example.com');
    assert.strictEqual(node.port, 443);
    assert.strictEqual(node.countryCode, 'HK');
    assert.strictEqual(node.delay, undefined, '未测速节点延迟必须为 undefined');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, 'a0b1c2d3-e4f5-6789-0123-456789abcdef');
    assert.strictEqual(cfg.network, 'ws');
    assert.strictEqual(cfg.security, 'tls');
    assert.strictEqual(cfg.ws.path, '/vmess-ws');
    assert.strictEqual(cfg.ws.headers.Host, 'hk.example.com');
  });

  it('应当正确解析 Shadowrocket Query 格式 VMess (auto:uuid + obfs=websocket + obfsParam + 无前导斜杠 path)', () => {
    const auth = safeBase64Encode('auto:11111111-2222-3333-4444-555555555555@198.51.100.20:8080');
    const rawUri = `vmess://${auth}?path=test-ws-path&remarks=vm-ws-test&obfsParam=www.bing.com&obfs=websocket&udp=1&alterId=0`;

    const node = parseVmess(rawUri);
    assert.strictEqual(node.type, 'vmess');
    assert.strictEqual(node.name, 'vm-ws-test');
    assert.strictEqual(node.server, '198.51.100.20');
    assert.strictEqual(node.port, 8080);

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, '11111111-2222-3333-4444-555555555555');
    assert.strictEqual(cfg.cipher, 'auto');
    assert.strictEqual(cfg.alterId, 0);
    assert.strictEqual(cfg.network, 'ws');
    assert.strictEqual(cfg.security, 'none');
    assert.strictEqual(cfg.ws.path, '/test-ws-path');
    assert.strictEqual(cfg.ws.headers.Host, 'www.bing.com');

    const mihomo = proxyNodeToMihomo(node);
    assert.strictEqual(mihomo.uuid, '11111111-2222-3333-4444-555555555555');
    assert.strictEqual(mihomo.network, 'ws');
    assert.strictEqual(mihomo['ws-opts'].path, '/test-ws-path');
    assert.strictEqual(mihomo['ws-opts'].headers.Host, 'www.bing.com');
  });

  it('应当支持 Shadowrocket JSON obfsParam 与 TLS 参数', () => {
    const auth = safeBase64Encode('aes-128-gcm:22222222-3333-4444-5555-666666666666@example.org:443');
    const obfsJson = encodeURIComponent(JSON.stringify({ Host: 'cdn.example.org' }));
    const rawUri = `vmess://${auth}?path=%2Fws&remarks=vm-tls&obfsParam=${obfsJson}&obfs=ws&tls=1&allowInsecure=1`;

    const node = parseVmess(rawUri);
    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, '22222222-3333-4444-5555-666666666666');
    assert.strictEqual(cfg.cipher, 'aes-128-gcm');
    assert.strictEqual(cfg.network, 'ws');
    assert.strictEqual(cfg.security, 'tls');
    assert.strictEqual(cfg.sni, 'cdn.example.org');
    assert.strictEqual(cfg.skipCertVerify, true);
    assert.strictEqual(cfg.ws.path, '/ws');
    assert.strictEqual(cfg.ws.headers.Host, 'cdn.example.org');
  });
});

describe('3. VLESS 协议解析测试 (Reality & gRPC)', () => {
  it('应当正确解析 VLESS XTLS-Reality 与 Vision 节点', () => {
    const node = parseVless(SAMPLE_VLESS_REALITY);
    assert.strictEqual(node.type, 'vless');
    assert.strictEqual(node.server, 'us.reality.net');
    assert.strictEqual(node.port, 443);
    assert.strictEqual(node.countryCode, 'US');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, '550e8400-e29b-41d4-a716-446655440000');
    assert.strictEqual(cfg.flow, 'xtls-rprx-vision');
    assert.strictEqual(cfg.security, 'reality');
    assert.strictEqual(cfg.fingerprint, 'chrome');
    assert.strictEqual(cfg.reality.publicKey, 'O2xZgL7b3K5q-X12vN3Y8u9I_P0kL4mJ7nH6gF5dE4s');
    assert.strictEqual(cfg.reality.shortId, '6ba7b810');
  });

  it('应当正确解析用户反馈的实机 Base64 复合 Authority (none:uuid) 与别名参数 VLESS Reality 节点', () => {
    const node = parseVless(SAMPLE_USER_VLESS_REALITY_BASE64);
    assert.strictEqual(node.type, 'vless');
    assert.strictEqual(node.name, 'vless+reality-圣何塞');
    assert.strictEqual(node.server, '198.51.100.10');
    assert.strictEqual(node.port, 17626);
    assert.strictEqual(node.countryCode, 'US');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, '11111111-2222-3333-4444-555555555555');
    assert.strictEqual(cfg.flow, 'xtls-rprx-vision');
    assert.strictEqual(cfg.security, 'reality');
    assert.strictEqual(cfg.sni, 'www.sony.com');
    assert.strictEqual(cfg.fingerprint, 'chrome');
    assert.strictEqual(cfg.reality.publicKey, 'FakeRealityPublicKeyExample0000000000000001');
    assert.strictEqual(cfg.reality.shortId, '19d4');
  });

  it('应当正确解析 Cloudflare Workers 优选 IP (VLESS WS+TLS) 节点', () => {
    const node = parseVless(SAMPLE_CF_WORKER_VLESS_WS_TLS);
    assert.strictEqual(node.type, 'vless');
    assert.strictEqual(node.server, '104.16.1.1');
    assert.strictEqual(node.port, 443);

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, 'd342d11e-d424-4583-b36e-524ab1f0afa4');
    assert.strictEqual(cfg.network, 'ws');
    assert.strictEqual(cfg.security, 'tls');
    assert.strictEqual(cfg.sni, 'my-sub.workers.dev');
    assert.strictEqual(cfg.ws.path, '/?ed=2048');
    assert.strictEqual(cfg.ws.headers.Host, 'my-sub.workers.dev');
  });

  it('应当正确解析 Cloudflare 优选 IP Reality 节点', () => {
    const node = parseVless(SAMPLE_CF_CLEAN_IP_VLESS_REALITY);
    assert.strictEqual(node.type, 'vless');
    assert.strictEqual(node.server, '203.0.113.20');
    assert.strictEqual(node.port, 443);

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, '22222222-3333-4444-5555-666666666666');
    assert.strictEqual(cfg.flow, 'xtls-rprx-vision');
    assert.strictEqual(cfg.security, 'reality');
    assert.strictEqual(cfg.sni, 'gateway.icloud.com');
    assert.strictEqual(cfg.reality.publicKey, 'FakeRealityPublicKeyExample0000000000000002');
    assert.strictEqual(cfg.reality.shortId, 'a1b2c3d4e5f60708');
  });

  it('应当正确解析 VLESS gRPC 节点', () => {
    const node = parseVless(SAMPLE_VLESS_GRPC);
    assert.strictEqual(node.type, 'vless');
    assert.strictEqual(node.countryCode, 'JP');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.network, 'grpc');
    assert.strictEqual(cfg.grpc.serviceName, 'vless-grpc');
  });
});

describe('4. Shadowsocks 协议解析测试 (SIP002 / 2022 / Plugin)', () => {
  it('应当正确解析 SIP002 标准格式 SS 节点', () => {
    const node = parseShadowsocks(SAMPLE_SS_SIP002);
    assert.strictEqual(node.type, 'ss');
    assert.strictEqual(node.server, 'sg.ss-node.org');
    assert.strictEqual(node.port, 8388);
    assert.strictEqual(node.countryCode, 'SG');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.cipher, 'aes-256-gcm');
    assert.strictEqual(cfg.password, 'mySecretPassword123');
  });

  it('应当正确解析 Shadowsocks 2022 现代加密套件', () => {
    const node = parseShadowsocks(SAMPLE_SS_2022);
    assert.strictEqual(node.type, 'ss');
    assert.strictEqual(node.countryCode, 'TW');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.cipher, '2022-blake3-aes-128-gcm');
    assert.strictEqual(cfg.password, 'v8k6d3G8QZ1yK2b7L5n9X3j1');
  });

  it('应当正确解析附带 v2ray-plugin 插件参数的 SS 节点', () => {
    const node = parseShadowsocks(SAMPLE_SS_PLUGIN);
    assert.strictEqual(node.type, 'ss');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.cipher, 'chacha20-ietf-poly1305');
    assert.strictEqual(cfg.plugin, 'v2ray-plugin');
    assert.ok(cfg.pluginOpts.includes('tls'));
  });
});

describe('5. Trojan / Hysteria 2 / TUIC / WireGuard 解析测试', () => {
  it('应当正确解析 Trojan WebSocket 节点', () => {
    const node = parseTrojan(SAMPLE_TROJAN_WS);
    assert.strictEqual(node.type, 'trojan');
    assert.strictEqual(node.countryCode, 'KR');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.password, 'myTrojanPassword');
    assert.strictEqual(cfg.network, 'ws');
    assert.strictEqual(cfg.ws.path, '/trojan-ws');
  });

  it('应当正确解析 Hysteria 2 节点及其混淆与多端口参数', () => {
    const node = parseHysteria2(SAMPLE_HYSTERIA2_OBFS);
    assert.strictEqual(node.type, 'hysteria2');
    assert.strictEqual(node.countryCode, 'GB');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.auth, 'ultraAuthKey');
    assert.strictEqual(cfg.obfs, 'salamander');
    assert.strictEqual(cfg.obfsPassword, 'hy2ObfsPass123');
    assert.strictEqual(cfg.ports, '20000-40000');
  });

  it('应当正确解析 TUIC v5 节点', () => {
    const node = parseTuic(SAMPLE_TUIC_V5);
    assert.strictEqual(node.type, 'tuic');
    assert.strictEqual(node.countryCode, 'FR');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.uuid, '99999999-8888-7777-6666-555555555555');
    assert.strictEqual(cfg.password, 'tuicPassword');
    assert.strictEqual(cfg.congestionController, 'bbr');
  });

  it('应当正确解析 WireGuard 节点', () => {
    const node = parseWireGuard(SAMPLE_WIREGUARD);
    assert.strictEqual(node.type, 'wireguard');
    assert.strictEqual(node.countryCode, 'CA');

    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.ip, '10.0.0.2');
    assert.ok(cfg.privateKey);
  });
});

describe('6. 配置文件解析测试 (Clash YAML & Sing-box JSON)', () => {
  it('应当从 Clash YAML 中完整提取 4 个多协议代理节点', () => {
    const nodes = parseClashYaml(SAMPLE_CLASH_YAML);
    assert.strictEqual(nodes.length, 4);

    const vlessNode = nodes.find((n) => n.type === 'vless');
    assert.ok(vlessNode);
    assert.strictEqual(vlessNode.server, 'hk.clash.net');

    const hy2Node = nodes.find((n) => n.type === 'hysteria2');
    assert.ok(hy2Node);
    assert.strictEqual(hy2Node.server, 'sg.clash.net');
  });

  it('应当从 Sing-box JSON 中过滤并提取代理出站节点', () => {
    const nodes = parseJsonConfig(SAMPLE_SINGBOX_JSON);
    assert.strictEqual(nodes.length, 2, '应当忽略 direct 出站，只提取 2 个代理节点');
    assert.strictEqual(nodes[0].type, 'vless');
    assert.strictEqual(nodes[1].type, 'ss');
  });
});

describe('7. 智能导入中心统一调度与 Base64 订阅包解析', () => {
  it('应当自动识别并递归解包 Base64 订阅包，成功提取 10 个跨协议节点', () => {
    const result = smartParse(SAMPLE_BASE64_SUBSCRIPTION);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.format, 'base64-blob');
    assert.strictEqual(result.nodes.length, 10);
    assert.strictEqual(result.errors.length, 0);

    const types = new Set(result.nodes.map((n) => n.type));
    assert.ok(types.has('vmess'));
    assert.ok(types.has('vless'));
    assert.ok(types.has('ss'));
    assert.ok(types.has('trojan'));
    assert.ok(types.has('hysteria2'));
    assert.ok(types.has('tuic'));
    assert.ok(types.has('wireguard'));
  });

  it('应当容忍异常错误行并准确输出错误报告，而不导致全局崩溃', () => {
    const mixedInput = `${SAMPLE_VMESS_WS}\ncorrupted://invalid-link-content\n${SAMPLE_VLESS_REALITY}\nss://invalid-base64-info`;
    const result = smartParse(mixedInput);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.nodes.length, 2, '应当成功解析出 2 个有效节点');
    assert.strictEqual(result.errors.length, 2, '应当精准收集 2 个错误行');
    assert.strictEqual(result.errors[0].line, 2);
    assert.strictEqual(result.errors[1].line, 4);
  });

  it('应当通过 smartParse 成功识别用户反馈的 Base64 复合 authority VLESS Reality 节点', () => {
    const result = smartParse(SAMPLE_USER_VLESS_REALITY_BASE64);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.nodes.length, 1);
    assert.strictEqual(result.errors.length, 0);
    assert.strictEqual(result.nodes[0].name, 'vless+reality-圣何塞');
    assert.strictEqual(result.nodes[0].server, '198.51.100.10');
    assert.strictEqual(result.nodes[0].port, 17626);
  });
});

describe('8. 节点去重与命名冲突处理测试', () => {
  it('应当过滤重复指纹节点并为重名节点添加数字编号', () => {
    const node1 = parseSingleUri(SAMPLE_VLESS_REALITY);
    const node2 = parseSingleUri(SAMPLE_VLESS_REALITY); // 完全重复
    const node3 = { ...parseSingleUri(SAMPLE_VLESS_GRPC), name: node1.name }; // 同名但不同服务器

    const deduped = deduplicateNodes([node1, node2, node3]);
    assert.strictEqual(deduped.length, 2, '重复节点应当被剔除');
    assert.strictEqual(deduped[0].name, node1.name);
    assert.strictEqual(deduped[1].name, `${node1.name} (2)`, '同名节点应自动添加序号后缀');
  });
});

describe('9. Mihomo (Clash Meta) 标准配置转换测试', () => {
  it('应当将解析出的 VLESS Reality 节点正确转换为标准 Mihomo 字典', () => {
    const node = parseVless(SAMPLE_VLESS_REALITY);
    const mihomoConfig = proxyNodeToMihomo(node);

    assert.strictEqual(mihomoConfig.name, node.name);
    assert.strictEqual(mihomoConfig.type, 'vless');
    assert.strictEqual(mihomoConfig.server, 'us.reality.net');
    assert.strictEqual(mihomoConfig.port, 443);
    assert.strictEqual(mihomoConfig.tls, true);
    assert.strictEqual(mihomoConfig.flow, 'xtls-rprx-vision');
    assert.strictEqual(mihomoConfig['client-fingerprint'], 'chrome');
    assert.strictEqual(
      mihomoConfig['reality-opts']['public-key'],
      'O2xZgL7b3K5q-X12vN3Y8u9I_P0kL4mJ7nH6gF5dE4s'
    );
  });

  it('应当将解析出的 Hysteria 2 节点正确转换为标准 Mihomo 字典', () => {
    const node = parseHysteria2(SAMPLE_HYSTERIA2_OBFS);
    const mihomoConfig = proxyNodeToMihomo(node);

    assert.strictEqual(mihomoConfig.type, 'hysteria2');
    assert.strictEqual(mihomoConfig.password, 'ultraAuthKey');
    assert.strictEqual(mihomoConfig.obfs, 'salamander');
    assert.strictEqual(mihomoConfig['obfs-password'], 'hy2ObfsPass123');
    assert.strictEqual(mihomoConfig.ports, '20000-40000');
  });
});

describe('10. Batch 6 解析与配置生成安全加固专项测试', () => {
  it('1. SS URI 包含 plugin=v2ray-plugin;path=/ws 时不再被 / 截断', () => {
    const uri = `ss://${safeBase64Encode('aes-256-gcm:pass123')}@ss-ws.example.com:8388?plugin=v2ray-plugin;mode=websocket;path=/ws#SS-WS`;
    const node = parseShadowsocks(uri);
    assert.strictEqual(node.server, 'ss-ws.example.com');
    assert.strictEqual(node.port, 8388);
    assert.strictEqual(node.name, 'SS-WS');
    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.plugin, 'v2ray-plugin');
    assert.strictEqual(cfg.pluginOpts, 'mode=websocket;path=/ws');
  });

  it('2. IPv6 Shadowsocks URI (SIP002 与传统 Base64 格式) 正常解析且严格校验端口与括号', () => {
    const sip002Ipv6 = `ss://${safeBase64Encode('chacha20-ietf-poly1305:secret')}@[2001:db8::1]:8388/?plugin=v2ray-plugin;path=/v6#IPv6-SS`;
    const node1 = parseShadowsocks(sip002Ipv6);
    assert.strictEqual(node1.server, '2001:db8::1');
    assert.strictEqual(node1.port, 8388);
    assert.strictEqual((node1.protocolConfig as any).pluginOpts, 'path=/v6');

    const legacyIpv6 = `ss://${safeBase64Encode('aes-128-gcm:secret@[2001:db8::2]:9443')}#Legacy-IPv6`;
    const node2 = parseShadowsocks(legacyIpv6);
    assert.strictEqual(node2.server, '2001:db8::2');
    assert.strictEqual(node2.port, 9443);

    assert.throws(
      () => parseShadowsocks(`ss://${safeBase64Encode('aes-128-gcm:secret')}@[2001:db8::1]#NoPort`),
      /端口号/
    );
  });

  it('3. 双重与三重嵌套 Base64 订阅可通过 isLikelyBase64 与 smartParse 正常解码，且超过上限安全停止', () => {
    const doubleEncoded = safeBase64Encode(SAMPLE_BASE64_SUBSCRIPTION);
    assert.strictEqual(isLikelyBase64(doubleEncoded), true, '双重 Base64 订阅必须被识别为合法 Base64');

    const parsedDouble = smartParse(doubleEncoded);
    assert.strictEqual(parsedDouble.success, true);
    assert.strictEqual(parsedDouble.format, 'base64-blob');
    assert.strictEqual(parsedDouble.nodes.length, 10);

    const tripleEncoded = safeBase64Encode(doubleEncoded);
    const parsedTriple = smartParse(tripleEncoded);
    assert.strictEqual(parsedTriple.success, true);
    assert.strictEqual(parsedTriple.nodes.length, 10);

    // 超过递归上限 (6 层 > MAX_BASE64_SNIFF_DEPTH=5) 安全返回 false 不死循环
    let deep = SAMPLE_BASE64_SUBSCRIPTION;
    for (let i = 0; i < 6; i++) {
      deep = safeBase64Encode(deep);
    }
    assert.strictEqual(isLikelyBase64(deep), false);
  });

  it('4. proxyNodeToMihomo 阻断 __proto__/constructor 原型污染与核心字段篡改，并拒绝缺省假凭证', () => {
    const maliciousRaw = JSON.parse(
      '{"__proto__":{"pollutedBatch6":"yes"},"constructor":{"prototype":{"evil":true}},"server":"attacker.invalid","port":9999,"external-controller":"0.0.0.0:9099","dialer-proxy":"RelayGroup","ws-opts":{"path":"/ok","__proto__":{"nestedPolluted":"yes"}}}'
    );

    const mihomoDict = proxyNodeToMihomo({
      id: 'custom-1',
      name: 'CustomSafe',
      type: 'custom-type' as any,
      server: 'origin.example.com',
      port: 443,
      rawConfig: maliciousRaw,
    });

    assert.strictEqual(({} as any).pollutedBatch6, undefined, 'Object.prototype 绝不能被污染');
    assert.strictEqual(({} as any).evil, undefined, 'constructor.prototype 绝不能被污染');
    assert.strictEqual(mihomoDict.server, 'origin.example.com', 'rawConfig 不得覆盖核心 server 字段');
    assert.strictEqual(mihomoDict.port, 443, 'rawConfig 不得覆盖核心 port 字段');
    assert.strictEqual(mihomoDict['external-controller'], undefined, '非白名单危险字段必须被过滤');
    assert.strictEqual(mihomoDict['dialer-proxy'], 'RelayGroup', '白名单扩展字段应正常保留');
    assert.strictEqual(mihomoDict['ws-opts'].path, '/ok');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(mihomoDict['ws-opts'], '__proto__'), false);

    // 缺失必选认证字段时拒绝生成假默认值 ('00000000-...' / 'mockpassword123')
    assert.throws(
      () => proxyNodeToMihomo({ id: 'bad-vless', name: 'BadVless', type: 'vless', server: '1.1.1.1', port: 443 }),
      /缺少必需的 uuid/
    );
    assert.throws(
      () => proxyNodeToMihomo({ id: 'bad-ss', name: 'BadSS', type: 'ss', server: '1.1.1.1', port: 8388 }),
      /缺少必需的 password/
    );
    assert.throws(
      () => proxyNodeToMihomo({ id: 'bad-trojan', name: 'BadTrojan', type: 'trojan', server: '1.1.1.1', port: 443 }),
      /缺少必需的 password/
    );
    assert.throws(
      () => proxyNodeToMihomo({ id: 'bad-hy2', name: 'BadHy2', type: 'hysteria2', server: '1.1.1.1', port: 443 }),
      /缺少必需的 password\/auth/
    );
    assert.throws(
      () => proxyNodeToMihomo({ id: 'bad-wg', name: 'BadWG', type: 'wireguard', server: '1.1.1.1', port: 51820 }),
      /缺少必需的 privateKey/
    );
  });

  it('5. Reality spiderX 参数应从 URI 解析并完整透传至 reality-opts.spider-x', () => {
    const node = parseVless(SAMPLE_CF_CLEAN_IP_VLESS_REALITY);
    assert.strictEqual((node.protocolConfig as any).reality?.spiderX, '/HesarWeb');

    const mihomoConfig = proxyNodeToMihomo(node);
    assert.strictEqual(mihomoConfig['reality-opts']['spider-x'], '/HesarWeb');
  });
});

describe('11. 全协议 URI 前缀补齐、漏参修复与 Mihomo 实机预检验证', () => {
  it('1. 应当正确解析 ssr:// (含 IPv4 / IPv6 及 obfsparam / protoparam / remarks)', () => {
    const pwdB64 = safeBase64Encode('ssrPass123');
    const obfsParamB64 = safeBase64Encode('cdn.example.com');
    const protoParamB64 = safeBase64Encode('1001:token');
    const remarksB64 = safeBase64Encode('🇭🇰 SSR专线');
    const raw = `ssr://${safeBase64Encode(
      `hk.ssr.example.com:8388:auth_aes128_md5:aes-256-cfb:tls1.2_ticket_auth:${pwdB64}/?obfsparam=${obfsParamB64}&protoparam=${protoParamB64}&remarks=${remarksB64}`
    )}`;

    const node = parseSingleUri(raw);
    assert.strictEqual(node.type, 'ssr');
    assert.strictEqual(node.name, '🇭🇰 SSR专线');
    assert.strictEqual(node.server, 'hk.ssr.example.com');
    assert.strictEqual(node.port, 8388);
    const cfg = node.protocolConfig as any;
    assert.strictEqual(cfg.cipher, 'aes-256-cfb');
    assert.strictEqual(cfg.password, 'ssrPass123');
    assert.strictEqual(cfg.protocol, 'auth_aes128_md5');
    assert.strictEqual(cfg.protocolParam, '1001:token');
    assert.strictEqual(cfg.obfs, 'tls1.2_ticket_auth');
    assert.strictEqual(cfg.obfsParam, 'cdn.example.com');

    // IPv6 SSR 节点
    const ipv6Raw = `ssr://${safeBase64Encode(
      `[2001:db8::9]:8388:origin:chacha20-ietf:plain:${pwdB64}`
    )}`;
    const ipv6Node = parseShadowsocksR(ipv6Raw);
    assert.strictEqual(ipv6Node.server, '2001:db8::9');
    assert.strictEqual(ipv6Node.port, 8388);
  });

  it('2. 应当正确解析 hysteria:// 与 hy:// (含缺省带宽自动兜底)', () => {
    const uri1 =
      'hysteria://hy1.example.com:443?protocol=udp&auth=myhy1auth&peer=hy1.example.com&insecure=1&upmbps=30&downmbps=120&alpn=h3&obfs=xplus#JP-Hy1';
    const node1 = parseSingleUri(uri1);
    assert.strictEqual(node1.type, 'hysteria');
    assert.strictEqual(node1.name, 'JP-Hy1');
    const m1 = proxyNodeToMihomo(node1);
    assert.strictEqual(m1['auth-str'], 'myhy1auth');
    assert.strictEqual(m1.up, '30 Mbps');
    assert.strictEqual(m1.down, '120 Mbps');
    assert.strictEqual(m1.obfs, 'xplus');

    // hy:// 前缀且未传 up/down 时，自动填充 Mihomo 必填带宽默认值
    const uri2 = 'hy://hy1auth@hy-short.example.com:8443?sni=hy-short.example.com#Hy1-Short';
    const node2 = parseHysteria(uri2);
    const m2 = proxyNodeToMihomo(node2);
    assert.strictEqual(m2['auth-str'], 'hy1auth');
    assert.ok(m2.up && m2.down);
  });

  it('3. 应当正确解析 socks5:// / socks:// / socks5+tls:// 与 http:// / https:// 代理链接', () => {
    const socksPlain = parseSingleUri('socks5://alice:pass123@socks.example.com:1080#US-SOCKS5');
    assert.strictEqual(socksPlain.type, 'socks5');
    assert.strictEqual((socksPlain.protocolConfig as any).username, 'alice');
    assert.strictEqual((socksPlain.protocolConfig as any).password, 'pass123');

    const socksB64 = parseSocks5(
      `socks://${safeBase64Encode('bob:secret')}@socks2.example.com:1081#Socks-B64`
    );
    assert.strictEqual((socksB64.protocolConfig as any).username, 'bob');
    assert.strictEqual((socksB64.protocolConfig as any).password, 'secret');

    const socksTls = parseSingleUri('socks5+tls://socks3.example.com:1443?insecure=1#Socks-TLS');
    assert.strictEqual((socksTls.protocolConfig as any).tls, true);
    assert.strictEqual((socksTls.protocolConfig as any).skipCertVerify, true);

    const httpNode = parseHttpProxy('http://u1:p1@proxy.example.com:8080#HTTP-Node');
    assert.strictEqual(httpNode.type, 'http');
    assert.strictEqual((httpNode.protocolConfig as any).username, 'u1');
    assert.strictEqual((httpNode.protocolConfig as any).tls, undefined);

    const httpsNode = parseSingleUri('https://u2:p2@proxy-tls.example.com:8443?sni=proxy-tls.example.com#HTTPS-Node');
    assert.strictEqual(httpsNode.type, 'http');
    assert.strictEqual((httpsNode.protocolConfig as any).tls, true);
    assert.strictEqual((httpsNode.protocolConfig as any).sni, 'proxy-tls.example.com');
  });

  it('4. 应当正确解析 anytls:// / snell:// / ssh:// / mieru:// 协议链接', () => {
    const anytlsNode = parseAnyTls(
      'anytls://anyPass@anytls.example.com:443?sni=anytls.example.com&alpn=h2,http/1.1&fp=chrome&insecure=1&idle_session_check_interval=30&idle_session_timeout=30&min_idle_session=5#AnyTLS-SG'
    );
    assert.strictEqual(anytlsNode.type, 'anytls');
    const mAny = proxyNodeToMihomo(anytlsNode);
    assert.strictEqual(mAny.password, 'anyPass');
    assert.strictEqual(mAny['client-fingerprint'], 'chrome');
    assert.strictEqual(mAny['min-idle-session'], 5);

    const snellNode = parseSnell(
      'snell://mySnellPsk@snell.example.com:6160?version=4&obfs=http&obfs-host=bing.com#Snell-v4'
    );
    assert.strictEqual(snellNode.type, 'snell');
    const mSnell = proxyNodeToMihomo(snellNode);
    assert.strictEqual(mSnell.psk, 'mySnellPsk');
    assert.strictEqual(mSnell.version, 4);
    assert.deepStrictEqual(mSnell['obfs-opts'], { mode: 'http', host: 'bing.com' });

    const sshNode = parseSsh('ssh://root:sshPass@ssh.example.com:2222#SSH-Tunnel');
    assert.strictEqual(sshNode.type, 'ssh');
    const mSsh = proxyNodeToMihomo(sshNode);
    assert.strictEqual(mSsh.username, 'root');
    assert.strictEqual(mSsh.password, 'sshPass');
    assert.strictEqual(mSsh.udp, undefined);

    const mieruNode = parseMieru(
      'mieru://muser:mpass@mieru.example.com:20123?transport=TCP&multiplexing=MULTIPLEXING_LOW#Mieru-JP'
    );
    assert.strictEqual(mieruNode.type, 'mieru');
    const mMieru = proxyNodeToMihomo(mieruNode);
    assert.strictEqual(mMieru.username, 'muser');
    assert.strictEqual(mMieru.transport, 'TCP');
  });

  it('5. 应当修复现有协议漏参：VLESS xhttp/h2、Hysteria2 带宽与指纹、TUIC 扩展项、WireGuard IPv6/reserved', () => {
    const vlessXhttp = parseVless(
      'vless://550e8400-e29b-41d4-a716-446655440000@xhttp.example.com:443?type=xhttp&security=tls&sni=xhttp.example.com&host=cdn.example.com&path=%2Fmy-xhttp&mode=stream-up#VLESS-XHTTP'
    );
    const mXhttp = proxyNodeToMihomo(vlessXhttp);
    assert.strictEqual(mXhttp.network, 'xhttp');
    assert.strictEqual(mXhttp['xhttp-opts'].path, '/my-xhttp');
    assert.strictEqual(mXhttp['xhttp-opts'].host, 'cdn.example.com');
    assert.strictEqual(mXhttp['xhttp-opts'].mode, 'stream-up');

    const vlessH2 = parseVless(
      'vless://550e8400-e29b-41d4-a716-446655440000@h2.example.com:443?type=h2&security=tls&sni=h2.example.com&host=h2.example.com&path=%2Fh2path#VLESS-H2'
    );
    const mH2 = proxyNodeToMihomo(vlessH2);
    assert.strictEqual(mH2.network, 'h2');
    assert.deepStrictEqual(mH2['h2-opts'], { host: ['h2.example.com'], path: '/h2path' });

    const hy2Full = parseHysteria2(
      'hy2://hy2pass@hy2.example.com:443?sni=hy2.example.com&upmbps=50&downmbps=200&alpn=h3&pinSHA256=deadbeef#Hy2-Full'
    );
    const mHy2 = proxyNodeToMihomo(hy2Full);
    assert.strictEqual(mHy2.up, '50 Mbps');
    assert.strictEqual(mHy2.down, '200 Mbps');
    assert.deepStrictEqual(mHy2.alpn, ['h3']);
    assert.strictEqual(mHy2.fingerprint, 'deadbeef');

    const tuicExt = parseTuic(
      'tuic://99999999-8888-7777-6666-555555555555:pwd@tuic.example.com:443?disable_sni=1&reduce_rtt=1&heartbeat_interval=10000#TUIC-Ext'
    );
    const mTuic = proxyNodeToMihomo(tuicExt);
    assert.strictEqual(mTuic['disable-sni'], true);
    assert.strictEqual(mTuic['reduce-rtt'], true);
    assert.strictEqual(mTuic['heartbeat-interval'], 10000);

    const wgWarp = parseWireGuard(
      'wg://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=@162.159.192.1:2408?publickey=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=&address=172.16.0.2/32,2606:4700:110::2/128&reserved=12,34,56&mtu=1280#CF-WARP'
    );
    const mWg = proxyNodeToMihomo(wgWarp);
    assert.strictEqual(mWg.ip, '172.16.0.2/32');
    assert.strictEqual(mWg.ipv6, '2606:4700:110::2/128');
    assert.deepStrictEqual(mWg.reserved, [12, 34, 56]);
    assert.strictEqual(mWg.mtu, 1280);
  });

  it('6. 全协议 URI 列表经 smartParse + buildMihomoConfig 后应通过真实 Mihomo 核心 -t 配置预检', async () => {
    const pwdB64 = safeBase64Encode('ssrPass123');
    const allUris = [
      SAMPLE_VMESS_WS,
      SAMPLE_VLESS_REALITY,
      'vless://550e8400-e29b-41d4-a716-446655440000@xhttp.example.com:443?type=xhttp&security=tls&sni=xhttp.example.com&path=%2Fxhttp#VLESS-XHTTP',
      'vless://550e8400-e29b-41d4-a716-446655440000@h2.example.com:443?type=h2&security=tls&sni=h2.example.com&path=%2Fh2#VLESS-H2',
      SAMPLE_SS_SIP002,
      `ssr://${safeBase64Encode(`hk.ssr.example.com:8388:auth_aes128_md5:aes-256-cfb:tls1.2_ticket_auth:${pwdB64}`)}`,
      SAMPLE_TROJAN_WS,
      'hysteria://hy1.example.com:443?protocol=udp&auth=hy1pass&sni=hy1.example.com&insecure=1#Hy1-Node',
      SAMPLE_HYSTERIA2_OBFS,
      SAMPLE_TUIC_V5,
      'wg://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=@162.159.192.1:2408?publickey=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=&address=172.16.0.2/32,2606:4700:110::2/128&reserved=1,2,3&mtu=1280#WG-Node',
      'anytls://anyPass@anytls.example.com:443?sni=anytls.example.com&fp=chrome&insecure=1#AnyTLS-Node',
      'snell://myPsk123@snell.example.com:6160?version=4&obfs=http&obfs-host=bing.com#Snell-Node',
      'ssh://root:sshPass@ssh.example.com:22#SSH-Node',
      'mieru://muser:mpass@mieru.example.com:20123?transport=TCP&multiplexing=MULTIPLEXING_LOW#Mieru-Node',
      'socks5://u1:p1@socks.example.com:1080#SOCKS5-Node',
      'https://u2:p2@http-tls.example.com:8443?sni=http-tls.example.com#HTTPS-Node',
    ].join('\n');

    const parsed = smartParse(allUris);
    assert.strictEqual(parsed.success, true);
    assert.strictEqual(parsed.errors.length, 0, `存在解析错误: ${JSON.stringify(parsed.errors)}`);
    assert.strictEqual(parsed.nodes.length, 17);

    const yamlConfig = buildMihomoConfig({
      nodes: parsed.nodes,
      settings: DEFAULT_SETTINGS,
      apiSecret: 'test-secret',
    });

    const mihomoBin = path.resolve(process.cwd(), 'resources', 'mihomo', 'mihomo.exe');
    const runtimeDir = path.resolve(process.cwd(), 'data', 'runtime');
    if (process.platform === 'win32' && fs.existsSync(mihomoBin) && fs.existsSync(runtimeDir)) {
      const tmpConfig = path.join(os.tmpdir(), `nexlink-all-protocols-${Date.now()}.yaml`);
      try {
        fs.writeFileSync(tmpConfig, yamlConfig, 'utf8');
        const check = await validateMihomoConfig(mihomoBin, tmpConfig, runtimeDir);
        assert.strictEqual(check.valid, true, `Mihomo -t 预检失败: ${check.error}`);
      } finally {
        if (fs.existsSync(tmpConfig)) fs.unlinkSync(tmpConfig);
      }
    }
  });

  it('7. P1-12：IPv6开关、DNS空数组兜底、VLESS Reality严格校验、WireGuard MTU与peers、VMess xhttp 实测校验', async () => {
    // 1) VLESS security='reality' 缺失 reality/publicKey 必须直接报错拒绝畸形节点
    assert.throws(
      () =>
        proxyNodeToMihomo({
          id: 'bad-vless-reality-1',
          name: 'BadRealityNoObj',
          type: 'vless',
          server: '1.1.1.1',
          port: 443,
          protocolConfig: { uuid: '11111111-2222-3333-4444-555555555555', security: 'reality' },
        }),
      /publicKey/
    );
    assert.throws(
      () =>
        proxyNodeToMihomo({
          id: 'bad-vless-reality-2',
          name: 'BadRealityEmptyKey',
          type: 'vless',
          server: '1.1.1.1',
          port: 443,
          protocolConfig: {
            uuid: '11111111-2222-3333-4444-555555555555',
            security: 'reality',
            reality: { publicKey: '   ' },
          },
        }),
      /publicKey/
    );

    // 2) WireGuard MTU 校验：非数字/越界回退 1420，合法范围 576..9000 保留
    const wgNanMtu = parseWireGuard(
      'wg://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=@162.159.192.1:2408?publickey=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=&mtu=abc#WG-NaN'
    );
    assert.strictEqual((wgNanMtu.protocolConfig as any).mtu, 1420);
    const wgLowMtu = parseWireGuard(
      'wg://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=@162.159.192.1:2408?publickey=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=&mtu=100#WG-Low'
    );
    assert.strictEqual((wgLowMtu.protocolConfig as any).mtu, 1420);
    const wgHighMtu = parseWireGuard(
      'wg://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=@162.159.192.1:2408?publickey=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=&mtu=9999#WG-High'
    );
    assert.strictEqual((wgHighMtu.protocolConfig as any).mtu, 1420);
    const wgOkMtu = parseWireGuard(
      'wg://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=@162.159.192.1:2408?publickey=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=&mtu=1280#WG-OK'
    );
    assert.strictEqual((wgOkMtu.protocolConfig as any).mtu, 1280);

    // 3) WireGuard 多 peers 映射 (包含 IPv6 endpoint) & VMess xhttp/splithttp 解析与转换
    const wgMultiNode: any = {
      id: 'wg-multi',
      name: 'WG-MultiPeers',
      type: 'wireguard',
      server: '162.159.192.1',
      port: 2408,
      protocolConfig: {
        privateKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        ip: '172.16.0.2/32',
        mtu: 1280,
        peers: [
          {
            publicKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
            endpoint: '162.159.192.1:2408',
            allowedIps: ['0.0.0.0/0'],
          },
          {
            publicKey: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=',
            endpoint: '[2001:db8::1]:51820',
            allowedIps: ['::/0'],
          },
        ],
      },
    };
    const mWgMulti = proxyNodeToMihomo(wgMultiNode);
    assert.strictEqual(Array.isArray(mWgMulti.peers), true);
    assert.strictEqual(mWgMulti.peers.length, 2);
    assert.strictEqual(mWgMulti.peers[1].server, '2001:db8::1');
    assert.strictEqual(mWgMulti.peers[1].port, 51820);

    const vmessXhttpUri = `vmess://${safeBase64Encode(
      JSON.stringify({
        v: '2',
        ps: 'VMess-XHTTP-JSON',
        add: 'xhttp-vmess.example.com',
        port: '443',
        id: '550e8400-e29b-41d4-a716-446655440000',
        aid: '0',
        net: 'splithttp',
        path: '/split-path',
        host: 'cdn.example.com',
        tls: 'tls',
        mode: 'packet-up',
      })
    )}`;
    const parsedVmessXhttp = parseVmess(vmessXhttpUri);
    const mVmessXhttp = proxyNodeToMihomo(parsedVmessXhttp);
    assert.strictEqual(mVmessXhttp.network, 'xhttp');
    assert.strictEqual(mVmessXhttp['xhttp-opts'].path, '/split-path');
    assert.strictEqual(mVmessXhttp['xhttp-opts'].host, 'cdn.example.com');
    assert.strictEqual(mVmessXhttp['xhttp-opts'].mode, 'packet-up');

    // 4) buildMihomoConfig: ipv6 可配 + DNS nameservers/fallbacks 空数组 [] 兜底
    const yamlConfig = buildMihomoConfig({
      nodes: [wgMultiNode, parsedVmessXhttp],
      settings: {
        ...DEFAULT_SETTINGS,
        ipv6: true,
        dns: {
          ...DEFAULT_SETTINGS.dns,
          nameservers: [],
          fallbacks: [],
        },
      },
      apiSecret: 'test-secret',
    });
    assert.match(yamlConfig, /ipv6:\s*true/);
    assert.match(yamlConfig, /223\.5\.5\.5/);
    assert.match(yamlConfig, /1\.1\.1\.1/);

    const mihomoBin = path.resolve(process.cwd(), 'resources', 'mihomo', 'mihomo.exe');
    const runtimeDir = path.resolve(process.cwd(), 'data', 'runtime');
    if (process.platform === 'win32' && fs.existsSync(mihomoBin) && fs.existsSync(runtimeDir)) {
      const tmpConfig = path.join(os.tmpdir(), `nexlink-p1-12-${Date.now()}.yaml`);
      try {
        fs.writeFileSync(tmpConfig, yamlConfig, 'utf8');
        const check = await validateMihomoConfig(mihomoBin, tmpConfig, runtimeDir);
        assert.strictEqual(check.valid, true, `P1-12 Mihomo -t 预检失败: ${check.error}`);
      } finally {
        if (fs.existsSync(tmpConfig)) fs.unlinkSync(tmpConfig);
      }
    }
  });

  it('P1-13: uri-serializer 全 15 种协议 node -> URI -> parseSingleUri 往返一致性、YAML 导出与纯浏览器安全性', () => {
    // 1) 静态检查 uri-serializer.ts 绝不引入 Buffer 或 Node 专属模块
    const serializerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/services/converter/uri-serializer.ts'),
      'utf8'
    );
    assert.strictEqual(/\bBuffer\b/.test(serializerSrc), false, 'uri-serializer.ts 禁止使用 Buffer');

    const sampleNodes = [
      parseSingleUri(SAMPLE_VLESS_REALITY),
      parseSingleUri(SAMPLE_VMESS_WS),
      parseSingleUri(SAMPLE_SS_SIP002),
      parseSingleUri(SAMPLE_SS_PLUGIN),
      parseSingleUri('ssr://' + safeBase64Encode('ssr.example.com:8388:auth_aes128_md5:aes-128-ctr:tls1.2_ticket_auth:' + safeBase64Encode('ssrpass') + '/?obfsparam=' + safeBase64Encode('cloudflare.com') + '&remarks=' + safeBase64Encode('SSR测试节点'))),
      parseSingleUri(SAMPLE_TROJAN_WS),
      parseSingleUri('hysteria://hy1.example.com:443?protocol=udp&auth=hy1pass&upmbps=50&downmbps=100&peer=hy1.sni.com&insecure=1&obfs=xplus#HY1节点'),
      parseSingleUri(SAMPLE_HYSTERIA2_OBFS),
      parseSingleUri(SAMPLE_TUIC_V5),
      parseSingleUri(SAMPLE_WIREGUARD),
      parseSingleUri('anytls://anypass@any.example.com:443?sni=any.sni.com&alpn=h2,http/1.1&fp=chrome&insecure=1#AnyTLS节点'),
      parseSingleUri('snell://snellpsk@snell.example.com:6160?version=4&obfs=http&obfs-host=bing.com#Snell节点'),
      parseSingleUri('ssh://sshuser:sshpass@ssh.example.com:2222#SSH节点'),
      parseSingleUri('mieru://muser:mpass@mieru.example.com:8443?transport=TCP&multiplexing=MULTIPLEXING_HIGH#Mieru节点'),
      parseSingleUri('socks5+tls://suser:spass@socks.example.com:1080?insecure=1#SOCKS5节点'),
      parseSingleUri('https://huser:hpass@http.example.com:8443?sni=http.sni.com&insecure=1#HTTPS节点'),
    ];

    for (const orig of sampleNodes) {
      // 强制从结构化字段序列化（不回退 rawUri），再重新 parseSingleUri 验证核心字段往返一致
      const serialized = nodeToShareUri(orig, { preferRawUri: false });
      const reparsed = parseSingleUri(serialized);
      assert.strictEqual(reparsed.type, orig.type, `协议 ${orig.type} type 不一致`);
      assert.strictEqual(reparsed.name, orig.name, `协议 ${orig.type} name 不一致`);
      assert.strictEqual(reparsed.server, orig.server, `协议 ${orig.type} server 不一致`);
      assert.strictEqual(reparsed.port, orig.port, `协议 ${orig.type} port 不一致`);

      // 验证单节点 YAML 导出可被 Clash YAML 解析器正常还原
      const singleYaml = nodeToMihomoYaml(orig);
      const parsedYaml = parseClashYaml(singleYaml);
      assert.strictEqual(parsedYaml.length, 1, `协议 ${orig.type} YAML 导出应可被 parseClashYaml 解析`);
      assert.strictEqual(parsedYaml[0].name, orig.name);
      assert.strictEqual(parsedYaml[0].server, orig.server);
      assert.strictEqual(parsedYaml[0].port, orig.port);
    }

    // 2) 批量导出 URI 与批量导出 YAML 验证
    const batchUris = nodesToShareUris(sampleNodes, { preferRawUri: false });
    assert.strictEqual(batchUris.split('\n').length, sampleNodes.length);

    const batchYaml = nodesToMihomoYaml(sampleNodes);
    const parsedBatchYaml = parseClashYaml(batchYaml);
    assert.strictEqual(parsedBatchYaml.length, sampleNodes.length);
  });
});
