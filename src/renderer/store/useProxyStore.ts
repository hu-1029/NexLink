import { create } from 'zustand';
import type { ProxyChain, ProxyNode } from '../../shared/types';
import { deduplicateNodes } from '../../services/node/dedup';
import { createNodeTests, runProbePool, type NodeTests } from './nodeTests';
import { isValidPort, isValidServer, nodeDelayMethod } from '../../services/node/node-utils';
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

interface ProxyStore extends NodeTests {
  nodes: ProxyNode[];
  groups: ProxyGroupTab[];
  selectedGroupId: string;
  activeNodeId: string;
  subscriptionFilter: string; // 'all' | subId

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
  autoRunId: number;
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
  ...createNodeTests(set, get),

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
  autoRunId: 0,
  lastAutoTestAt: null,

  setNodes: (nodes) => {
    set({ nodes });
    const state = get();
    if (state.activeOutboundMode === 'chain' || state.isAutoTesting) return;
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
      autoRunId: get().autoRunId + 1,
      isAutoTesting: false,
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
      autoRunId: get().autoRunId + 1,
      isAutoTesting: false,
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
    if (mode === 'auto') {
      await get().runAutoSelectCheck({ reason: 'activate' });
      return;
    }

    set({ autoRunId: state.autoRunId + 1, isAutoTesting: false });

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
    const initial = get();
    const periodic = (options?.reason ?? 'interval') === 'interval';
    if (periodic && initial.activeOutboundMode !== 'auto') return;
    if (initial.testTotal) {
      if (!periodic) set({ testSpeedMessage: '请等待当前测速完成后再优选。' });
      return;
    }
    if (initial.isAutoTesting) return;

    const scope = periodic ? initial.autoScopeSubId : initial.subscriptionFilter;
    const scopedNodes = () => getScopedAutoCandidates(
      get().nodes, useProfileStore.getState().subscriptions, scope
    );
    const candidates = scopedNodes();
    if (!candidates.length) {
      if (!periodic) set({ testSpeedMessage: '当前范围没有可优选的节点。' });
      return;
    }

    const runId = initial.autoRunId + 1;
    // 手动选节点、重测或切换订阅后，旧任务不得切换出站或覆盖新结果。
    const superseded = () => {
      const state = get();
      return state.autoRunId !== runId || state.lastManualRun !== initial.lastManualRun ||
        state.activeOutboundMode !== initial.activeOutboundMode || state.activeNodeId !== initial.activeNodeId ||
        state.subscriptionFilter !== initial.subscriptionFilter;
    };
    set({
      autoRunId: runId,
      isAutoTesting: true,
      ...(!periodic && { testSpeedMessage: null }),
    });

    try {
      const core = window.nexlinkAPI?.core;
      const isRunning = options?.coreRunning ??
        await core?.getStatus?.().then(status => status.running).catch(() => false);
      if (superseded() || (periodic && !isRunning)) return;

      const method = isRunning ? 'CONNECT' : 'TCP';
      const measured = new Map<ProxyNode, ProxyNode>();
      await runProbePool(candidates, isRunning ? 6 : 8, async node => {
        const { name, server, port, type } = node;
        const value = await core.testNodeDelay(
          { name, server, port, type }, method, isRunning ? 3000 : 2500
        ).catch(() => -1);
        const delay = Number.isFinite(value) && value > 0 ? value : -1;
        measured.set(node, { ...node, delay, delayMethod: nodeDelayMethod(method, type), isAlive: delay > 0 });
      }, superseded);
      if (superseded()) return;

      // 仅比较本轮完整的结果，避免新增或编辑过的节点带入旧延迟。
      const current = scopedNodes();
      if (current.length !== candidates.length || current.some(node => !measured.has(node))) {
        if (!periodic) set({ testSpeedMessage: '节点列表已变化，请重新优选。' });
        return;
      }
      const updatedNodes = get().nodes.map(node => measured.get(node) ?? node);
      set({ nodes: updatedNodes, lastAutoTestAt: Date.now() });
      window.nexlinkAPI?.storage?.saveNodes(updatedNodes).catch(console.error);

      // 主动优选取本轮最低延迟，定时巡检保留 100ms 防抖。
      const { targetNode } = evaluateAutoSelectCandidate({
        candidates: current.map(node => measured.get(node)!),
        currentNodeId: periodic ? initial.activeNodeId : undefined,
        toleranceMs: DEFAULT_AUTO_SELECT_TOLERANCE_MS,
      });
      if (!targetNode) {
        if (!periodic) set({ testSpeedMessage: '本轮没有测通的节点，已保留当前连接。' });
        return;
      }
      if (periodic && targetNode.id === initial.activeNodeId) return;
      if (isRunning && targetNode.id !== initial.activeNodeId) {
        const switched = await core.selectNode('🚀 节点选择', targetNode.name);
        if (superseded()) return;
        if (switched === false) {
          set({ testSpeedMessage: '代理核心未能切换节点，已保留当前选择。' });
          return;
        }
      }
      set({
        activeOutboundMode: 'auto',
        autoScopeSubId: scope,
        activeNodeId: targetNode.id,
        activeChainId: '',
        selectedOutboundName: targetNode.name,
      });
      window.nexlinkAPI?.storage?.saveState({
        outboundMode: 'auto',
        autoScopeSubId: scope,
        activeNodeId: targetNode.id,
        selectedNodeName: targetNode.name,
      }).catch(console.error);
    } catch (error) {
      if (!superseded()) set({ testSpeedMessage: '优选失败，请检查代理核心和网络连接。' });
      console.warn('自动优选失败', error);
    } finally {
      if (get().autoRunId === runId) set({ isAutoTesting: false });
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
    if (state.subscriptionFilter === subId) return;
    const auto = state.activeOutboundMode === 'auto';
    set({
      subscriptionFilter: subId,
      autoRunId: state.autoRunId + 1,
      isAutoTesting: false,
      ...(auto && { autoScopeSubId: subId }),
    });
    if (auto) void get().runAutoSelectCheck({ reason: 'scope-change' });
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
