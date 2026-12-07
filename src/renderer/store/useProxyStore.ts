import { create } from 'zustand';
import type { ProxyChain, ProxyNode } from '../../shared/types';
import { deduplicateNodes } from '../../services/node/dedup';
import { isValidPort, isValidServer } from '../../services/node/node-utils';
import { detectCountry } from '../../services/parser/country';
import { nodeToShareUri } from '../../services/converter/uri-serializer';
import {
  DEFAULT_AUTO_SELECT_TOLERANCE_MS,
  evaluateAutoSelectCandidate,
  getScopedAutoCandidates,
} from '../../services/node/auto-select';
import { useProfileStore } from './useProfileStore';

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ProxyGroupTab {
  id: string;
  name: string;
  type: 'select' | 'url-test' | 'fallback';
}

export const DEFAULT_PROXY_GROUPS: ProxyGroupTab[] = [
  { id: 'proxy', name: '🚀 节点选择', type: 'select' },
  { id: 'chain', name: '🔗 链式代理', type: 'select' },
];

export function formatChainOutboundName(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith('🔗') ? trimmed : `🔗 ${trimmed}`;
}

export function normalizeChainName(name: string): string {
  return name.replace(/^🔗\s*/, '').trim();
}

async function measureNodeDelayByMethod(
  node: Pick<ProxyNode, 'name' | 'server' | 'port' | 'type'>,
  method: 'TCP' | 'ICMP' | 'CONNECT',
  timeout = 2500
): Promise<number> {
  let realDelay = -1;
  try {
    if (window.nexlinkAPI?.core?.testNodeDelay) {
      try {
        realDelay = await window.nexlinkAPI.core.testNodeDelay(
          { name: node.name, server: node.server, port: node.port, type: node.type },
          method,
          timeout
        );
      } catch {
        // fallback
      }
    }

    if (realDelay <= 0 && window.nexlinkAPI?.core?.testDelay) {
      try {
        realDelay = await window.nexlinkAPI.core.testDelay(
          node.name,
          'http://cp.cloudflare.com/generate_204',
          timeout
        );
      } catch {
        if (node.name.includes('#')) {
          const cleanName = node.name.split('#').pop() || node.name;
          try {
            realDelay = await window.nexlinkAPI.core.testDelay(
              cleanName,
              'http://cp.cloudflare.com/generate_204',
              timeout
            );
          } catch {
            // ignore
          }
        }
      }
    }
  } catch {
    realDelay = -1;
  }
  return realDelay;
}

async function resolveEffectiveDelayMethod(
  preferredMethod: 'TCP' | 'ICMP' | 'CONNECT'
): Promise<'TCP' | 'ICMP' | 'CONNECT'> {
  if (preferredMethod !== 'CONNECT') return preferredMethod;
  if (window.nexlinkAPI?.core?.getStatus) {
    try {
      const st = await window.nexlinkAPI.core.getStatus();
      if (st.running) return 'CONNECT';
    } catch {
      // ignore
    }
  }
  return 'TCP';
}

interface ProxyStore {
  nodes: ProxyNode[];
  groups: ProxyGroupTab[];
  selectedGroupId: string;
  activeNodeId: string;
  subscriptionFilter: string; // 'all' | subId
  isTestingSpeed: boolean;
  testSpeedMessage: string | null;
  delayTestMethod: 'TCP' | 'ICMP' | 'CONNECT';
  testingNodeIds: string[];
  isTestingDownloadSpeed: boolean;
  testingSpeedNodeIds: string[];

  // 链式代理 (Proxy Chaining / Relay)
  chains: ProxyChain[];
  chainDelays: Record<string, number>;
  testingChainIds: string[];
  activeChainId: string;
  activeOutboundMode: 'node' | 'chain' | 'auto';
  selectedOutboundName: string;

  // 智能优选与故障转移状态
  autoScopeSubId: string; // 'all' 或具体订阅 ID
  isAutoTesting: boolean;
  lastAutoTestAt: number | null;

  // Actions
  setActiveOutboundMode: (mode: 'node' | 'chain' | 'auto', targetName?: string) => Promise<void>;
  runAutoSelectCheck: (options?: {
    reason?: 'activate' | 'scope-change' | 'interval' | 'manual';
    coreRunning?: boolean;
  }) => Promise<void>;
  reorderNode: (fromIndex: number, toIndex: number) => Promise<void>;
  setNodes: (nodes: ProxyNode[]) => void;
  setSelectedGroupId: (id: string) => void;
  setActiveNodeId: (id: string) => void;
  hydrateActiveNode: (
    id: string,
    selectedNodeName?: string,
    outboundMode?: 'node' | 'chain' | 'auto',
    autoScopeSubId?: string
  ) => void;
  setSubscriptionFilter: (subId: string) => void;
  setDelayTestMethod: (method: 'TCP' | 'ICMP' | 'CONNECT') => void;
  testAllDelays: (coreRunning?: boolean) => Promise<void>;
  testSingleNodeDelay: (nodeId: string) => Promise<void>;
  testSingleNodeSpeed: (nodeId: string) => Promise<void>;
  testAllSpeeds: () => Promise<void>;
  cancelDownloadSpeedTest: () => Promise<void>;
  clearTestMessage: () => void;
  addNodes: (newNodes: ProxyNode[]) => void;
  updateNode: (
    id: string,
    patch: {
      name?: string;
      server?: string;
      port?: number;
      protocolConfig?: Record<string, any>;
    }
  ) => Promise<{ success: boolean; error?: string; node?: ProxyNode }>;
  deleteNode: (id: string) => void;
  clearAllNodes: () => void;

  // 链式代理 Actions
  setChains: (chains: ProxyChain[]) => void;
  saveChains: (chains: ProxyChain[]) => Promise<void>;
  addChain: (chain: Omit<ProxyChain, 'id' | 'createdAt'>) => Promise<void>;
  updateChain: (id: string, patch: Partial<ProxyChain>) => Promise<void>;
  deleteChain: (id: string) => Promise<void>;
  toggleChain: (id: string) => Promise<void>;
  setActiveChain: (chain: ProxyChain) => Promise<void>;
  testChainDelay: (chainId: string) => Promise<void>;
}

export const useProxyStore = create<ProxyStore>((set, get) => ({
  nodes: [],
  groups: DEFAULT_PROXY_GROUPS,
  selectedGroupId: 'proxy',
  activeNodeId: '',
  subscriptionFilter: 'all',
  isTestingSpeed: false,
  testSpeedMessage: null,
  delayTestMethod: 'TCP',
  testingNodeIds: [],
  isTestingDownloadSpeed: false,
  testingSpeedNodeIds: [],

  // 链式代理初始状态
  chains: [],
  chainDelays: {},
  testingChainIds: [],
  activeChainId: '',
  activeOutboundMode: 'node',
  selectedOutboundName: '',

  // 智能优选与故障转移初始状态
  autoScopeSubId: 'all',
  isAutoTesting: false,
  lastAutoTestAt: null,

  setNodes: (nodes) => {
    set({ nodes });
    const state = get();
    if (state.activeOutboundMode === 'chain') return;
    if (state.activeOutboundMode === 'auto') {
      const subs = useProfileStore.getState().subscriptions;
      const candidates = getScopedAutoCandidates(nodes, subs, state.autoScopeSubId);
      const currentValid = state.activeNodeId && candidates.some((n) => n.id === state.activeNodeId);
      if (!currentValid && candidates.length > 0) {
        const decision = evaluateAutoSelectCandidate({ candidates });
        const picked = decision.targetNode || candidates[0];
        if (picked) {
          set({ activeNodeId: picked.id, selectedOutboundName: picked.name });
        }
      }
      return;
    }
    const currentActive = state.activeNodeId;
    if (!currentActive || !nodes.some((n) => n.id === currentActive)) {
      if (nodes.length > 0 && !state.activeChainId) {
        set({ activeNodeId: nodes[0].id, selectedOutboundName: nodes[0].name });
      }
    }
  },

  setSelectedGroupId: (id) => set({ selectedGroupId: id }),

  setActiveNodeId: (id) => {
    const node = get().nodes.find((n) => n.id === id);
    set({
      activeNodeId: id,
      activeChainId: '',
      activeOutboundMode: 'node',
      selectedOutboundName: node?.name || '',
    });
    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage
        .saveState({
          outboundMode: 'node',
          activeNodeId: id,
          selectedNodeName: node?.name,
        })
        .catch(console.error);
    }
    if (node && window.nexlinkAPI?.core) {
      window.nexlinkAPI.core.selectNode('🚀 节点选择', node.name).catch((err: any) => {
        console.warn('切换出站节点提示:', err.message);
      });
    }
  },

  hydrateActiveNode: (id, selectedNodeName, outboundMode, autoScopeSubId) => {
    const state = get();
    const resolvedScope = autoScopeSubId || state.autoScopeSubId || 'all';
    if (outboundMode === 'auto' || selectedNodeName === '⚡ 自动选择') {
      const subs = useProfileStore.getState().subscriptions;
      const candidates = getScopedAutoCandidates(state.nodes, subs, resolvedScope);
      const matched =
        (id ? candidates.find((n) => n.id === id) : undefined) ||
        (selectedNodeName && selectedNodeName !== '⚡ 自动选择'
          ? candidates.find((n) => n.name === selectedNodeName)
          : undefined) ||
        evaluateAutoSelectCandidate({ candidates }).targetNode ||
        candidates[0];
      set({
        activeNodeId: matched?.id || '',
        activeChainId: '',
        activeOutboundMode: 'auto',
        autoScopeSubId: resolvedScope,
        subscriptionFilter: resolvedScope,
        selectedOutboundName: matched?.name || '',
      });
      return;
    }
    const matchedChain = selectedNodeName
      ? state.chains.find(
          (c) =>
            c.name === selectedNodeName ||
            formatChainOutboundName(c.name) === selectedNodeName ||
            normalizeChainName(c.name) === normalizeChainName(selectedNodeName)
        )
      : undefined;
    if (outboundMode === 'chain' || matchedChain) {
      if (matchedChain) {
        set({
          activeNodeId: '',
          activeChainId: matchedChain.id,
          activeOutboundMode: 'chain',
          selectedOutboundName: formatChainOutboundName(matchedChain.name),
        });
        return;
      }
    }
    const node = state.nodes.find((n) => n.id === id) || (selectedNodeName ? state.nodes.find((n) => n.name === selectedNodeName) : undefined);
    if (node) {
      set({ activeNodeId: node.id, activeChainId: '', activeOutboundMode: 'node', selectedOutboundName: node.name });
    }
  },

  setChains: (chains) => set({ chains }),

  saveChains: async (chains) => {
    set({ chains });
    if (window.nexlinkAPI?.system) {
      try {
        await window.nexlinkAPI.system.updateSettings({ proxyChains: chains });
      } catch (err: any) {
        console.error('保存链式代理配置失败:', err);
      }
    }
  },

  addChain: async (chainData) => {
    const newChain: ProxyChain = {
      ...chainData,
      id: `chain-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: Date.now(),
    };
    const updated = [...get().chains, newChain];
    await get().saveChains(updated);
  },

  updateChain: async (id, patch) => {
    const updated = get().chains.map((c) => (c.id === id ? { ...c, ...patch } : c));
    await get().saveChains(updated);
  },

  deleteChain: async (id) => {
    const updated = get().chains.filter((c) => c.id !== id);
    if (get().activeChainId === id) {
      set({ activeChainId: '' });
    }
    await get().saveChains(updated);
  },

  toggleChain: async (id) => {
    const chain = get().chains.find((c) => c.id === id);
    if (!chain) return;
    await get().updateChain(id, { enabled: !chain.enabled });
  },

  setActiveChain: async (chain) => {
    const chainGroupName = formatChainOutboundName(chain.name);
    set({
      activeChainId: chain.id,
      activeNodeId: '',
      activeOutboundMode: 'chain',
      selectedOutboundName: chainGroupName,
    });
    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage
        .saveState({
          outboundMode: 'chain',
          selectedNodeName: chainGroupName,
          activeNodeId: '',
        })
        .catch(console.error);
    }
    if (window.nexlinkAPI?.core) {
      try {
        await window.nexlinkAPI.core.selectNode('🚀 节点选择', chainGroupName);
      } catch (err: any) {
        console.warn('切换到链式代理出站提示:', err.message);
      }
    }
  },

  setActiveOutboundMode: async (mode, targetName) => {
    const state = get();
    const subs = useProfileStore.getState().subscriptions;

    if (mode === 'auto') {
      const scopeSubId = state.subscriptionFilter || state.autoScopeSubId || 'all';
      const candidates = getScopedAutoCandidates(state.nodes, subs, scopeSubId);
      const decision = evaluateAutoSelectCandidate({
        candidates,
        currentNodeId: state.activeNodeId,
        toleranceMs: DEFAULT_AUTO_SELECT_TOLERANCE_MS,
      });
      const immediateNode =
        decision.targetNode ||
        candidates.find((n) => n.id === state.activeNodeId) ||
        candidates[0];

      set({
        activeOutboundMode: 'auto',
        autoScopeSubId: scopeSubId,
        selectedOutboundName: immediateNode?.name || '',
        activeNodeId: immediateNode?.id || '',
        activeChainId: '',
      });

      if (window.nexlinkAPI?.storage) {
        window.nexlinkAPI.storage
          .saveState({
            outboundMode: 'auto',
            autoScopeSubId: scopeSubId,
            selectedNodeName: immediateNode?.name || '',
            activeNodeId: immediateNode?.id || '',
          })
          .catch(console.error);
      }

      if (immediateNode?.name && window.nexlinkAPI?.core) {
        try {
          await window.nexlinkAPI.core.selectNode('🚀 节点选择', immediateNode.name);
        } catch (err: any) {
          console.warn('切换智能优选初始节点提示:', err.message);
        }
      }

      void get().runAutoSelectCheck({ reason: 'activate' });
      return;
    }

    let outName = targetName;
    if (mode === 'chain') {
      outName = targetName || '🔗 链式代理';
      set({
        activeOutboundMode: 'chain',
        selectedOutboundName: outName,
        activeNodeId: '',
      });
    } else {
      const node = state.nodes.find((n) => n.id === state.activeNodeId) || state.nodes[0];
      outName = targetName || node?.name || '';
      set({
        activeOutboundMode: 'node',
        selectedOutboundName: outName,
        activeChainId: '',
      });
    }

    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage
        .saveState({
          outboundMode: mode,
          selectedNodeName: outName,
          activeNodeId: mode === 'node' ? get().activeNodeId : '',
        })
        .catch(console.error);
    }

    if (outName && window.nexlinkAPI?.core) {
      try {
        await window.nexlinkAPI.core.selectNode('🚀 节点选择', outName);
      } catch (err: any) {
        console.warn('切换出站策略提示:', err.message);
      }
    }
  },

  runAutoSelectCheck: async (options) => {
    const reason = options?.reason || 'interval';
    if (get().isAutoTesting) return;

    const initialState = get();
    if (reason === 'interval' && initialState.activeOutboundMode !== 'auto') {
      return;
    }

    let isRunning = options?.coreRunning;
    if (typeof isRunning !== 'boolean' && window.nexlinkAPI?.core) {
      try {
        const st = await window.nexlinkAPI.core.getStatus();
        isRunning = st.running;
      } catch {
        isRunning = false;
      }
    }

    // 后台定时巡检仅在代理核心运行中执行，避免核心关闭时无效测速
    if (reason === 'interval' && !isRunning) {
      return;
    }

    const subs = useProfileStore.getState().subscriptions;
    const scopeSubId = initialState.autoScopeSubId || initialState.subscriptionFilter || 'all';
    const candidates = getScopedAutoCandidates(initialState.nodes, subs, scopeSubId);
    if (candidates.length === 0) {
      return;
    }

    set({ isAutoTesting: true });

    try {
      const delayResults = new Map<string, number>();
      const BATCH_SIZE = 4;

      const testOneCandidate = async (node: ProxyNode): Promise<number> => {
        if (isRunning && window.nexlinkAPI?.core?.testDelay) {
          try {
            const d = await window.nexlinkAPI.core.testDelay(
              node.name,
              'http://cp.cloudflare.com/generate_204',
              3000
            );
            if (d > 0) return d;
          } catch {
            if (node.name.includes('#')) {
              const cleanName = node.name.split('#').pop() || node.name;
              try {
                const d = await window.nexlinkAPI.core.testDelay(
                  cleanName,
                  'http://cp.cloudflare.com/generate_204',
                  3000
                );
                if (d > 0) return d;
              } catch {
                // ignore
              }
            }
          }
          return -1;
        }

        if (window.nexlinkAPI?.core?.testNodeDelay) {
          try {
            return await window.nexlinkAPI.core.testNodeDelay(
              { name: node.name, server: node.server, port: node.port, type: node.type },
              'TCP',
              2500
            );
          } catch {
            return -1;
          }
        }
        return -1;
      };

      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const batchRes = await Promise.all(
          batch.map(async (node) => ({ id: node.id, delay: await testOneCandidate(node) }))
        );
        for (const item of batchRes) {
          delayResults.set(item.id, item.delay);
        }
      }

      const updatedNodes = get().nodes.map((n) => {
        if (!delayResults.has(n.id)) return n;
        const d = delayResults.get(n.id)!;
        return { ...n, delay: d, isAlive: d > 0 };
      });
      set({ nodes: updatedNodes, lastAutoTestAt: Date.now() });

      if (window.nexlinkAPI?.storage) {
        window.nexlinkAPI.storage.saveNodes(updatedNodes).catch(console.error);
      }

      // 若用户仍在自动优选模式下，按 100ms 阈值与断线故障转移策略决定是否切换出站
      const latestState = get();
      if (latestState.activeOutboundMode === 'auto' || reason === 'manual') {
        const latestScope =
          latestState.autoScopeSubId || latestState.subscriptionFilter || 'all';
        const latestCandidates = getScopedAutoCandidates(
          updatedNodes,
          useProfileStore.getState().subscriptions,
          latestScope
        );
        const decision = evaluateAutoSelectCandidate({
          candidates: latestCandidates,
          currentNodeId: latestState.activeNodeId,
          toleranceMs: DEFAULT_AUTO_SELECT_TOLERANCE_MS,
        });

        if (
          decision.targetNode &&
          (decision.action === 'switch' || latestState.activeNodeId !== decision.targetNode.id)
        ) {
          const target = decision.targetNode;
          const shouldSwitch =
            decision.action === 'switch' &&
            (latestState.activeOutboundMode === 'auto' || reason === 'manual');

          if (shouldSwitch) {
            set({
              activeOutboundMode: 'auto',
              autoScopeSubId: latestScope,
              activeNodeId: target.id,
              activeChainId: '',
              selectedOutboundName: target.name,
            });

            if (window.nexlinkAPI?.storage) {
              window.nexlinkAPI.storage
                .saveState({
                  outboundMode: 'auto',
                  autoScopeSubId: latestScope,
                  activeNodeId: target.id,
                  selectedNodeName: target.name,
                })
                .catch(console.error);
            }

            if (isRunning && window.nexlinkAPI?.core) {
              try {
                await window.nexlinkAPI.core.selectNode('🚀 节点选择', target.name);
              } catch (err: any) {
                console.warn('自动优选切换节点提示:', err.message);
              }
            }
          }
        }
      }
    } finally {
      set({ isAutoTesting: false });
    }
  },

  reorderNode: async (fromIndex: number, toIndex: number) => {
    const list = [...get().nodes];
    if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) return;
    const [item] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, item);
    set({ nodes: list });
    if (window.nexlinkAPI?.storage) {
      await window.nexlinkAPI.storage.saveNodes(list).catch(console.error);
    }
    if (window.nexlinkAPI?.core) {
      try {
        const st = await window.nexlinkAPI.core.getStatus();
        if (st.running) {
          await window.nexlinkAPI.core.restart({ nodes: list });
        }
      } catch (err: any) {
        console.warn('重启应用故障转移顺位提示:', err.message);
      }
    }
  },

  testChainDelay: async (chainId: string) => {
    const chain = get().chains.find((c) => c.id === chainId);
    if (!chain) return;

    set((state) => ({
      testingChainIds: state.testingChainIds.includes(chainId)
        ? state.testingChainIds
        : [...state.testingChainIds, chainId],
    }));

    const chainGroupName = chain.name.startsWith('🔗') ? chain.name : `🔗 ${chain.name}`;
    let realDelay = -1;
    const startTime = Date.now();

    try {
      if (window.nexlinkAPI?.core?.testDelay) {
        try {
          realDelay = await window.nexlinkAPI.core.testDelay(
            chainGroupName,
            'http://cp.cloudflare.com/generate_204',
            3500
          );
        } catch {
          // fallback
        }
      }

      // 若核心未开启或中继组未能直测，根据链路节点延迟叠加算力开销
      if (realDelay <= 0) {
        const nodes = get().nodes;
        let sumDelay = 0;
        let validHopCount = 0;
        for (const nid of chain.nodeIds) {
          const n = nodes.find((item) => item.id === nid);
          if (n && n.delay && n.delay > 0) {
            sumDelay += n.delay;
            validHopCount++;
          }
        }
        if (validHopCount >= 2) {
          // 链路中转握手开销加权
          realDelay = Math.round(sumDelay * 0.85 + 28);
        }
      }
    } catch {
      realDelay = -1;
    } finally {
      const elapsed = Date.now() - startTime;
      if (elapsed < 400) {
        await new Promise((r) => setTimeout(r, 400 - elapsed));
      }

      set((state) => ({
        chainDelays: { ...state.chainDelays, [chainId]: realDelay },
        testingChainIds: state.testingChainIds.filter((id) => id !== chainId),
      }));
    }
  },

  setSubscriptionFilter: (subId) => {
    const state = get();
    if (state.activeOutboundMode === 'auto') {
      const subs = useProfileStore.getState().subscriptions;
      const candidates = getScopedAutoCandidates(state.nodes, subs, subId);
      const currentInScope = candidates.find((n) => n.id === state.activeNodeId);
      const immediateNode =
        currentInScope ||
        evaluateAutoSelectCandidate({ candidates }).targetNode ||
        candidates[0];

      set({
        subscriptionFilter: subId,
        autoScopeSubId: subId,
        ...(immediateNode
          ? { activeNodeId: immediateNode.id, selectedOutboundName: immediateNode.name }
          : {}),
      });

      if (window.nexlinkAPI?.storage) {
        window.nexlinkAPI.storage
          .saveState({
            outboundMode: 'auto',
            autoScopeSubId: subId,
            ...(immediateNode
              ? { activeNodeId: immediateNode.id, selectedNodeName: immediateNode.name }
              : {}),
          })
          .catch(console.error);
      }

      if (immediateNode && !currentInScope && window.nexlinkAPI?.core) {
        window.nexlinkAPI.core.selectNode('🚀 节点选择', immediateNode.name).catch(() => {});
      }

      void get().runAutoSelectCheck({ reason: 'scope-change' });
    } else {
      set({ subscriptionFilter: subId });
    }
  },
  setDelayTestMethod: (method) => set({ delayTestMethod: method }),
  clearTestMessage: () => set({ testSpeedMessage: null }),

  testSingleNodeDelay: async (nodeId: string) => {
    const node = get().nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const method = get().delayTestMethod;

    // 加入测试队列，UI 显示 3 个动态跳跃小点
    set((state) => ({
      testingNodeIds: state.testingNodeIds.includes(nodeId)
        ? state.testingNodeIds
        : [...state.testingNodeIds, nodeId],
    }));

    const startTime = Date.now();
    const realDelay = await measureNodeDelayByMethod(node, method, 2500);

    // 保持至少 400ms 的平滑测速动画节奏，杜绝瞬间闪退
    const elapsed = Date.now() - startTime;
    if (elapsed < 400) {
      await new Promise((r) => setTimeout(r, 400 - elapsed));
    }

    set((state) => {
      const updatedNodes = state.nodes.map((n) =>
        n.id === nodeId ? { ...n, delay: realDelay, isAlive: realDelay > 0 } : n
      );
      if (window.nexlinkAPI?.storage) {
        window.nexlinkAPI.storage.saveNodes(updatedNodes).catch(console.error);
      }
      return {
        nodes: updatedNodes,
        testingNodeIds: state.testingNodeIds.filter((id) => id !== nodeId),
      };
    });
  },

  testAllDelays: async (coreRunning?: boolean) => {
    if (get().isTestingSpeed) return;
    const method = get().delayTestMethod;
    const currentNodes = [...get().nodes];
    if (currentNodes.length === 0) {
      set({
        isTestingSpeed: false,
        testSpeedMessage: '当前节点列表为空，请先导入或更新订阅后再测延迟。',
      });
      return;
    }

    set({
      isTestingSpeed: true,
      testSpeedMessage: null,
      testingNodeIds: currentNodes.map((n) => n.id),
    });

    let isRunning = coreRunning;
    if (typeof isRunning !== 'boolean' && window.nexlinkAPI?.core) {
      try {
        const st = await window.nexlinkAPI.core.getStatus();
        isRunning = st.running;
      } catch {
        isRunning = false;
      }
    }

    // 只有 CONNECT (代理全链路) 必须依赖核心运行中
    if (method === 'CONNECT' && (!isRunning || !window.nexlinkAPI?.core)) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      set({
        isTestingSpeed: false,
        testingNodeIds: [],
        testSpeedMessage: 'CONNECT 方式需经代理隧道向外测延迟，请在仪表盘启动核心后再试，或切换为 TCP / ICMP 直连。',
      });
      return;
    }

    // 仅测试节点延迟（不触发下载测速），使用受控并发池 + 批量节流刷新状态
    const CONCURRENCY = method === 'CONNECT' ? 6 : 8;
    const pendingUpdates = new Map<string, number>();
    const completedIds = new Set<string>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushUpdates = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingUpdates.size === 0 && completedIds.size === 0) return;

      const updatesSnapshot = new Map(pendingUpdates);
      const completedSnapshot = new Set(completedIds);
      pendingUpdates.clear();
      completedIds.clear();

      set((state) => ({
        testingNodeIds: state.testingNodeIds.filter((id) => !completedSnapshot.has(id)),
        nodes: state.nodes.map((n) => {
          if (!updatesSnapshot.has(n.id)) return n;
          const delay = updatesSnapshot.get(n.id)!;
          return { ...n, delay, isAlive: delay > 0 };
        }),
      }));
    };

    const scheduleFlush = () => {
      if (pendingUpdates.size >= 4) {
        flushUpdates();
        return;
      }
      if (flushTimer === null) {
        flushTimer = setTimeout(flushUpdates, 120);
      }
    };

    try {
      let cursor = 0;
      const workerCount = Math.min(CONCURRENCY, currentNodes.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < currentNodes.length) {
          const idx = cursor++;
          const node = currentNodes[idx];
          let realDelay = -1;
          try {
            realDelay = await measureNodeDelayByMethod(node, method, 2500);
          } catch {
            realDelay = -1;
          }
          pendingUpdates.set(node.id, realDelay);
          completedIds.add(node.id);
          scheduleFlush();
        }
      });
      await Promise.all(workers);
    } finally {
      flushUpdates();
    }

    const finalNodes = get().nodes;
    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveNodes(finalNodes).catch(console.error);
    }

    const methodLabels: Record<string, string> = {
      TCP: 'TCP 握手直连',
      ICMP: 'ICMP Ping 直连',
      CONNECT: 'CONNECT 代理全链路',
    };
    set({
      isTestingSpeed: false,
      testingNodeIds: [],
      testSpeedMessage: `已使用 [${methodLabels[method] || method}] 方式完成全部节点延迟测试`,
    });
  },

  testSingleNodeSpeed: async (nodeId: string) => {
    const node = get().nodes.find((n) => n.id === nodeId);
    if (!node || get().testingSpeedNodeIds.includes(nodeId) || get().isTestingDownloadSpeed) return;

    set((state) => ({
      testingNodeIds: state.testingNodeIds.includes(nodeId)
        ? state.testingNodeIds
        : [...state.testingNodeIds, nodeId],
      testingSpeedNodeIds: [...state.testingSpeedNodeIds, nodeId],
    }));

    const effectiveMethod = await resolveEffectiveDelayMethod(get().delayTestMethod);
    const delayStart = Date.now();
    const realDelay = await measureNodeDelayByMethod(node, effectiveMethod, 2500);
    const delayElapsed = Date.now() - delayStart;
    if (delayElapsed < 300) {
      await new Promise((r) => setTimeout(r, 300 - delayElapsed));
    }

    set((state) => ({
      testingNodeIds: state.testingNodeIds.filter((id) => id !== nodeId),
      nodes: state.nodes.map((n) =>
        n.id === nodeId ? { ...n, delay: realDelay, isAlive: realDelay > 0 } : n
      ),
    }));

    let bps = -1;
    try {
      if (window.nexlinkAPI?.core?.testNodeSpeed) {
        bps = await window.nexlinkAPI.core.testNodeSpeed(node);
      }
    } catch {
      bps = -1;
    } finally {
      set((state) => {
        const updatedNodes = state.nodes.map((n) =>
          n.id === nodeId ? { ...n, downloadSpeed: bps } : n
        );
        if (window.nexlinkAPI?.storage) {
          window.nexlinkAPI.storage.saveNodes(updatedNodes).catch(console.error);
        }
        return {
          nodes: updatedNodes,
          testingNodeIds: state.testingNodeIds.filter((id) => id !== nodeId),
          testingSpeedNodeIds: state.testingSpeedNodeIds.filter((id) => id !== nodeId),
        };
      });
    }
  },

  testAllSpeeds: async () => {
    if (get().isTestingDownloadSpeed) {
      await get().cancelDownloadSpeedTest();
      return;
    }

    const subs = useProfileStore.getState().subscriptions;
    const scope = get().subscriptionFilter || 'all';
    const targetNodes = getScopedAutoCandidates(get().nodes, subs, scope);
    if (targetNodes.length === 0) {
      set({ testSpeedMessage: '当前范围暂无可测速的节点，请先导入或启用订阅。' });
      return;
    }

    const targetIds = new Set(targetNodes.map((n) => n.id));
    set((state) => ({
      isTestingDownloadSpeed: true,
      testSpeedMessage: null,
      testingNodeIds: Array.from(new Set([...state.testingNodeIds, ...targetIds])),
      testingSpeedNodeIds: targetNodes.map((n) => n.id),
    }));

    // 点击测速时必须连同延迟一起测试（先快速并行完成延迟探测，避免下载占满带宽影响延迟数值）
    const effectiveMethod = await resolveEffectiveDelayMethod(get().delayTestMethod);
    const BATCH_SIZE = 4;
    for (let i = 0; i < targetNodes.length; i += BATCH_SIZE) {
      if (!get().isTestingDownloadSpeed) break;
      const chunk = targetNodes.slice(i, i + BATCH_SIZE);
      const chunkResults = await Promise.all(
        chunk.map(async (node) => ({
          id: node.id,
          delay: await measureNodeDelayByMethod(node, effectiveMethod, 2500),
        }))
      );
      const chunkResultMap = new Map(chunkResults.map((r) => [r.id, r.delay]));
      set((state) => ({
        testingNodeIds: state.testingNodeIds.filter((id) => !chunkResultMap.has(id)),
        nodes: state.nodes.map((n) => {
          if (!chunkResultMap.has(n.id)) return n;
          const d = chunkResultMap.get(n.id)!;
          return { ...n, delay: d, isAlive: d > 0 };
        }),
      }));
    }

    if (!get().isTestingDownloadSpeed) {
      set((state) => ({
        testingNodeIds: state.testingNodeIds.filter((id) => !targetIds.has(id)),
        testingSpeedNodeIds: [],
      }));
      return;
    }

    const unsubscribe = window.nexlinkAPI?.core?.onSpeedTestProgress?.(({ nodeId, downloadSpeed }) => {
      set((state) => ({
        testingSpeedNodeIds: state.testingSpeedNodeIds.filter((id) => id !== nodeId),
        nodes: state.nodes.map((n) => (n.id === nodeId ? { ...n, downloadSpeed } : n)),
      }));
    });

    try {
      if (window.nexlinkAPI?.core?.testBatchSpeed) {
        const finalMap = await window.nexlinkAPI.core.testBatchSpeed(targetNodes);
        set((state) => ({
          nodes: state.nodes.map((n) =>
            Object.prototype.hasOwnProperty.call(finalMap, n.id)
              ? { ...n, downloadSpeed: finalMap[n.id] }
              : n
          ),
        }));
      }
    } finally {
      unsubscribe?.();
      const latestNodes = get().nodes;
      if (window.nexlinkAPI?.storage) {
        window.nexlinkAPI.storage.saveNodes(latestNodes).catch(console.error);
      }
      set((state) => ({
        isTestingDownloadSpeed: false,
        testingNodeIds: state.testingNodeIds.filter((id) => !targetIds.has(id)),
        testingSpeedNodeIds: [],
      }));
    }
  },

  cancelDownloadSpeedTest: async () => {
    try {
      await window.nexlinkAPI?.core?.cancelSpeedTest?.();
    } catch {
      // ignore
    }
    set({
      isTestingDownloadSpeed: false,
      testingNodeIds: [],
      testingSpeedNodeIds: [],
    });
  },

  addNodes: (newNodes) => {
    const current = get().nodes;
    const deduped = deduplicateNodes(newNodes, current);
    const combined = [...deduped, ...current];
    set({ nodes: combined });

    if (!get().activeNodeId && combined.length > 0) {
      get().setActiveNodeId(combined[0].id);
    }

    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveNodes(combined).catch(console.error);
    }
  },

  updateNode: async (id, patch) => {
    const state = get();
    const target = state.nodes.find((n) => n.id === id);
    if (!target) {
      return { success: false, error: '目标节点不存在' };
    }

    const nextName = (patch.name ?? target.name).trim();
    if (!nextName) {
      return { success: false, error: '节点名称不能为空' };
    }

    const nextServer = (patch.server ?? target.server).trim();
    if (!isValidServer(nextServer)) {
      return { success: false, error: '服务器地址无效（不能为空或包含空白字符）' };
    }

    const nextPort = patch.port !== undefined ? Number(patch.port) : target.port;
    if (!isValidPort(nextPort)) {
      return { success: false, error: '端口号必须为 1-65535 的有效整数' };
    }

    const nextProtocolConfig: Record<string, any> = {
      ...((target.protocolConfig as Record<string, any>) || {}),
    };
    if (patch.protocolConfig && typeof patch.protocolConfig === 'object') {
      for (const [key, val] of Object.entries(patch.protocolConfig)) {
        if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
        if (val === undefined) {
          delete nextProtocolConfig[key];
        } else {
          Object.defineProperty(nextProtocolConfig, key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }

    const geo = detectCountry(nextName, nextServer);
    const draftNode: ProxyNode = {
      ...target,
      name: nextName,
      server: nextServer,
      port: nextPort,
      country: geo.country,
      countryCode: geo.countryCode,
      protocolConfig: nextProtocolConfig as ProxyNode['protocolConfig'],
      rawUri: undefined,
      rawConfig: undefined,
    };

    let regeneratedUri: string | undefined;
    try {
      regeneratedUri = nodeToShareUri(draftNode, { preferRawUri: false });
    } catch {
      regeneratedUri = undefined;
    }

    const updatedNode: ProxyNode = {
      ...draftNode,
      rawUri: regeneratedUri,
    };

    const updatedNodes = state.nodes.map((n) => (n.id === id ? updatedNode : n));
    const isActiveNode =
      state.activeNodeId === id ||
      (state.activeOutboundMode !== 'chain' && state.selectedOutboundName === target.name);

    set({
      nodes: updatedNodes,
      ...(isActiveNode && state.activeOutboundMode !== 'chain'
        ? { selectedOutboundName: nextName }
        : {}),
    });

    if (window.nexlinkAPI?.storage) {
      await window.nexlinkAPI.storage.saveNodes(updatedNodes).catch(console.error);
      if (isActiveNode && state.activeOutboundMode !== 'chain' && target.name !== nextName) {
        window.nexlinkAPI.storage.saveState({ selectedNodeName: nextName }).catch(console.error);
      }
    }

    // 若修改的是当前活跃节点（或所涉链式代理成员）且核心运行中，自动触发一次平滑热重载
    const usedInActiveChain =
      state.activeOutboundMode === 'chain' &&
      Boolean(state.activeChainId) &&
      state.chains.some((c) => c.id === state.activeChainId && c.nodeIds.includes(id));

    if ((isActiveNode || usedInActiveChain) && window.nexlinkAPI?.core) {
      try {
        const coreStatus = await window.nexlinkAPI.core.getStatus();
        if (coreStatus.running) {
          const selectedNodeName =
            state.activeOutboundMode !== 'chain' && isActiveNode
              ? nextName
              : state.selectedOutboundName || undefined;
          if (typeof window.nexlinkAPI.core.hotReload === 'function') {
            await window.nexlinkAPI.core.hotReload({
              nodes: updatedNodes,
              selectedNodeName,
            });
          } else {
            await window.nexlinkAPI.core.restart({
              nodes: updatedNodes,
              selectedNodeName,
            });
          }
        }
      } catch (err: any) {
        console.warn('编辑节点后热重载提示:', err?.message || err);
      }
    }

    return { success: true, node: updatedNode };
  },

  deleteNode: (id) => {
    const remaining = get().nodes.filter((n) => n.id !== id);
    set({ nodes: remaining });

    if (get().activeNodeId === id) {
      const fallbackId = remaining.length > 0 ? remaining[0].id : '';
      get().setActiveNodeId(fallbackId);
    }

    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveNodes(remaining).catch(console.error);
    }
  },

  clearAllNodes: () => {
    set({ nodes: [], activeNodeId: '' });
    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveNodes([]).catch(console.error);
      window.nexlinkAPI.storage.saveState({ activeNodeId: '' }).catch(console.error);
    }
  },
}));
