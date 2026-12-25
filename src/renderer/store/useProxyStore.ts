import { create } from 'zustand';
import type { ProxyChain, ProxyNode } from '../../shared/types';
import {
  findSelectedChain,
  formatChainOutboundName,
  isChainAvailable,
  PROXY_GROUP_SELECT,
  resolveSelectedNodeName,
  ROLLBACK_CONFIRMED_MARKER,
} from '../../shared/constants';
import { resolveCoreLifecycleState, isCoreTransitioningState } from '../../shared/core-status';
import { deduplicateNodes } from '../../services/node/dedup';
import { createNodeTests, runProbePool, type NodeTests } from './nodeTests';
import { isValidPort, isValidServer, nodeDelayMethod } from '../../services/node/node-utils';
import { detectCountry } from '../../services/parser/country';
import { nodeToShareUri } from '../../services/converter/uri-serializer';
import {
  DEFAULT_AUTO_SELECT_TOLERANCE_MS,
  evaluateAutoSelectCandidate,
  getConvertibleAutoCandidates,
  resolveScopedAutoNode,
} from '../../services/node/auto-select';
import { showToast } from '../components/common/Toast';
import { useProfileStore } from './useProfileStore';

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let nextManualRequestId = 0;
let lastPublishedManualId = 0;
let lastAbortedBeforeSelectId = 0;
let unpublishedSelection: { name: string; rollbackTo: string; requestId: number } | null = null;

function isConfirmedRollbackError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return msg.includes(ROLLBACK_CONFIRMED_MARKER);
}

function hasUnconfirmedRollbackHint(message: string): boolean {
  return message.includes('无法确认原出站已恢复') || message.includes('未能确认内核已恢复原出站');
}

export interface ProxyGroupTab {
  id: string;
  name: string;
  type: 'select' | 'url-test' | 'fallback';
}

export const DEFAULT_PROXY_GROUPS: ProxyGroupTab[] = [
  { id: 'proxy', name: '🚀 节点选择', type: 'select' },
  { id: 'chain', name: '🔗 链式代理', type: 'select' },
];

export { formatChainOutboundName, normalizeChainName } from '../../shared/constants';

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
  pendingSelection: { name: string } | null;
  pendingRecovery: { name: string; rollbackTo: string } | null;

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
  setActiveNodeId: (id: string) => Promise<void>;
  selectManual: (mode: 'node' | 'chain', id: string) => Promise<void>;
  hydrateActiveNode: (
    id: string,
    selectedNodeName?: string,
    outboundMode?: 'node' | 'chain' | 'auto',
    autoScopeSubId?: string,
    activeChainId?: string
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

export function selectChainExit(state: ProxyStore): ProxyNode | undefined {
  if (state.activeOutboundMode !== 'chain') return;
  const chain = state.chains.find(c => c.id === state.activeChainId);
  if (!chain || !isChainAvailable(chain, state.nodes)) return;
  const exitId = chain.nodeIds.at(-1);
  return state.nodes.find(n => n.id === exitId);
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
  pendingSelection: null,
  pendingRecovery: null,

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
      // 已明确处于暂停态（无选中节点与名称）时，不随节点列表变动擅自兜底选中首项
      if (!state.activeNodeId && !state.selectedOutboundName) return;
      const subs = useProfileStore.getState().subscriptions;
      const candidates = getConvertibleAutoCandidates(nodes, subs, state.autoScopeSubId);
      const picked = resolveScopedAutoNode(candidates, state.activeNodeId, state.selectedOutboundName);
      set({ activeNodeId: picked?.id || '', selectedOutboundName: picked?.name || '' });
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

  setActiveNodeId: (id) => get().selectManual('node', id),

  selectManual: async (mode, id) => {
    const resolveName = () => {
      const { nodes, chains } = get();
      if (mode === 'node') return nodes.find(n => n.id === id)?.name;
      const chain = chains.find(c => c.id === id);
      return chain && isChainAvailable(chain, nodes) ? formatChainOutboundName(chain.name) : undefined;
    };
    const name = resolveName();
    if (!name) return;

    // 每次点击都有独立身份，连续点击同一目标也不能让先前的回包覆盖本次状态。
    const requestId = ++nextManualRequestId;
    // 暂停时界面没有选中的节点，但内核的实际目标是对应的拒绝策略组。
    const initial = get();
    const baseline = resolveSelectedNodeName(initial.nodes, {
      outboundMode: initial.activeOutboundMode,
      activeNodeId: initial.activeNodeId,
      activeChainId: initial.activeChainId,
      autoScopeSubId: initial.autoScopeSubId,
      selectedNodeName: initial.selectedOutboundName,
    }, initial.chains);
    if (unpublishedSelection && unpublishedSelection.rollbackTo !== baseline) {
      unpublishedSelection = null;
      if (get().pendingRecovery) set({ pendingRecovery: null });
    }
    const request = { name };
    const current = () => get().pendingSelection === request;
    set({ pendingSelection: request, autoRunId: get().autoRunId + 1, isAutoTesting: false });
    let enteredSelectNode = false;
    const revertUnpublished = async (rollbackTo: string): Promise<boolean> => {
      try {
        const { core } = window.nexlinkAPI ?? {};
        if (!core || !rollbackTo) return false;
        return (await core.selectNode(PROXY_GROUP_SELECT, rollbackTo, { rollbackTo })) === true;
      } catch (err) {
        return isConfirmedRollbackError(err);
      }
    };
    try {
      const { core, storage } = window.nexlinkAPI ?? {};
      const status = core ? await core.getStatus() : { running: false };
      if (!current()) return;
      if (!status || typeof status.running !== 'boolean') throw new Error('无法确认代理核心状态。');
      const lifecycle = resolveCoreLifecycleState(status);
      if (isCoreTransitioningState(lifecycle)) throw new Error('代理核心正在启动或停止，请稍后再试。');
      if (resolveName() !== name) throw new Error('出站列表已变化，请重新选择。');
      const running = lifecycle === 'running';
      const pendingRevert =
        unpublishedSelection && unpublishedSelection.rollbackTo === baseline ? unpublishedSelection : null;
      if (running) {
        enteredSelectNode = true;
        // 前一次选择可能已经写入内核，而 IPC 成功回包尚未送达。
        const rollbackTo = pendingRevert?.rollbackTo ?? (initial.pendingSelection ? baseline : undefined);
        let confirmed: boolean;
        try {
          confirmed = rollbackTo
            ? await core.selectNode(PROXY_GROUP_SELECT, name, { rollbackTo })
            : await core.selectNode(PROXY_GROUP_SELECT, name);
        } catch (err) {
          let confirmedRollback = false;
          if (pendingRevert && unpublishedSelection === pendingRevert) {
            confirmedRollback = isConfirmedRollbackError(err);
            if (confirmedRollback) {
              unpublishedSelection = null;
              if (current() && get().pendingRecovery) set({ pendingRecovery: null });
            } else if (current()) {
              set({ pendingRecovery: { name: pendingRevert.name, rollbackTo: pendingRevert.rollbackTo } });
            }
          }
          if (current() && pendingRevert && !confirmedRollback) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!hasUnconfirmedRollbackHint(msg)) {
              throw new Error(`${msg}（未能确认内核已恢复原出站，请检查代理核心）`);
            }
          }
          throw err;
        }
        if (!current()) {
          // 前一次切换在更新的点击等待状态查询期间已于内核生效：记录未发布状态供后者回退，或在其已提前中止时恢复基线
          if (confirmed === true && lastPublishedManualId < requestId) {
            const targetBaseline = pendingRevert?.rollbackTo || baseline;
            if (targetBaseline) {
              unpublishedSelection = { name, rollbackTo: targetBaseline, requestId };
              if (!get().pendingSelection && lastAbortedBeforeSelectId > requestId) {
                const restored = await revertUnpublished(targetBaseline);
                if (unpublishedSelection?.requestId === requestId) {
                  if (restored) {
                    unpublishedSelection = null;
                    if (get().pendingRecovery?.rollbackTo === targetBaseline) set({ pendingRecovery: null });
                  } else {
                    set({ pendingRecovery: { name, rollbackTo: targetBaseline } });
                    showToast({
                      type: 'error',
                      title: '出站恢复未确认',
                      message: `未能确认内核已恢复至 ${targetBaseline}，请检查代理核心。`,
                    });
                  }
                }
              }
            }
          }
          return;
        }
        if (confirmed !== true) {
          if (pendingRevert && unpublishedSelection === pendingRevert) {
            set({ pendingRecovery: { name: pendingRevert.name, rollbackTo: pendingRevert.rollbackTo } });
            throw new Error('代理核心未确认切换（未能确认内核已恢复原出站，请检查代理核心）。');
          }
          throw new Error('代理核心未确认切换，请检查目标是否可用。');
        }
        if (resolveName() !== name) {
          if (pendingRevert && unpublishedSelection === pendingRevert) {
            unpublishedSelection = { name, rollbackTo: pendingRevert.rollbackTo, requestId };
            set({ pendingRecovery: { name, rollbackTo: pendingRevert.rollbackTo } });
            throw new Error('出站列表已变化，请重新选择（未能确认内核已恢复原出站，请检查代理核心）。');
          }
          throw new Error('出站列表已变化，请重新选择。');
        }
      } else if (pendingRevert && unpublishedSelection === pendingRevert) {
        unpublishedSelection = null;
        if (get().pendingRecovery) set({ pendingRecovery: null });
      }

      const activeNodeId = mode === 'node' ? id : '';
      const activeChainId = mode === 'chain' ? id : '';
      const commit = () => {
        lastPublishedManualId = Math.max(lastPublishedManualId, requestId);
        unpublishedSelection = null;
        set({
          activeNodeId, activeChainId, activeOutboundMode: mode, selectedOutboundName: name,
          pendingRecovery: null,
        });
      };
      if (running) commit();
      try {
        const saved = await storage?.saveState({
          outboundMode: mode, activeNodeId, selectedNodeName: name,
          ...(mode === 'chain' && { activeChainId }),
        });
        if (saved === false) throw new Error('保存失败');
      } catch {
        if (current()) showToast({
          type: 'error', title: running ? '出站已切换，但未能保存' : '预选保存失败',
          message: '请检查本地存储后重试。',
        });
        return;
      }
      if (current() && !running) commit();
    } catch (error) {
      let message = error instanceof Error ? error.message : '请检查代理核心后重试。';
      if (!enteredSelectNode && current()) {
        lastAbortedBeforeSelectId = Math.max(lastAbortedBeforeSelectId, requestId);
        const pendingRevert =
          unpublishedSelection && unpublishedSelection.rollbackTo === baseline ? unpublishedSelection : null;
        if (pendingRevert) {
          const restored = await revertUnpublished(pendingRevert.rollbackTo);
          if (restored) {
            if (unpublishedSelection === pendingRevert) {
              unpublishedSelection = null;
              if (get().pendingRecovery) set({ pendingRecovery: null });
            }
          } else {
            if (unpublishedSelection === pendingRevert) {
              set({ pendingRecovery: { name: pendingRevert.name, rollbackTo: pendingRevert.rollbackTo } });
            }
            if (!hasUnconfirmedRollbackHint(message)) {
              message += '（未能确认内核已恢复原出站，请检查代理核心）';
            }
          }
        }
      }
      if (current()) showToast({
        type: 'error', title: '出站切换失败',
        message,
      });
    } finally {
      if (current()) set({ pendingSelection: null });
    }
  },

  hydrateActiveNode: (id, selectedNodeName, outboundMode, autoScopeSubId, activeChainId) => {
    // 订阅刷新会推送上次保存的快照，不能据此断言内核已回滚或清除待恢复提示。
    const state = get();
    const resolvedScope = autoScopeSubId || state.autoScopeSubId || 'all';
    if (outboundMode === 'auto' || (!outboundMode && selectedNodeName === '⚡ 自动选择')) {
      const subs = useProfileStore.getState().subscriptions;
      // 尊重主进程明确返回的空选中状态（暂停态），且仅在可生成出站的候选中恢复
      const matched = !id && !selectedNodeName
        ? undefined
        : resolveScopedAutoNode(
            getConvertibleAutoCandidates(state.nodes, subs, resolvedScope),
            id,
            selectedNodeName
          );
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
    const matchedChain = findSelectedChain(state.chains, { activeNodeId: id, selectedNodeName, outboundMode, activeChainId });
    if (outboundMode === 'chain' || matchedChain) {
      set({
        activeNodeId: '',
        activeChainId: matchedChain?.id || activeChainId || '',
        activeOutboundMode: 'chain',
        selectedOutboundName: matchedChain ? formatChainOutboundName(matchedChain.name) : selectedNodeName || '',
      });
      return;
    }
    const node = state.nodes.find((n) => n.id === id) || (selectedNodeName ? state.nodes.find((n) => n.name === selectedNodeName) : undefined);
    if (node) {
      set({ activeNodeId: node.id, activeChainId: '', activeOutboundMode: 'node', selectedOutboundName: node.name });
    }
  },

  setChains: (chains) => {
    const active = chains.find(c => c.id === get().activeChainId);
    set({ chains, ...(active && { selectedOutboundName: formatChainOutboundName(active.name) }) });
  },

  saveChains: async (chains) => {
    if (window.nexlinkAPI?.system) {
      try {
        await window.nexlinkAPI.system.updateSettings({ proxyChains: chains });
      } catch (err: any) {
        console.error('保存链式代理配置失败:', err);
        showToast({ type: 'error', title: '保存链式代理配置失败', message: err.message });
        return;
      }
    }
    get().setChains(chains);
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
    await get().saveChains(updated);
  },

  toggleChain: async (id) => {
    const chain = get().chains.find((c) => c.id === id);
    if (!chain) return;
    await get().updateChain(id, { enabled: !chain.enabled });
  },

  setActiveChain: (chain) => get().selectManual('chain', chain.id),

  setActiveOutboundMode: async (mode, targetName) => {
    const state = get();
    if (mode === 'auto') {
      await get().runAutoSelectCheck({ reason: 'activate' });
      return;
    }

    if (mode === 'chain') {
      const chain = findSelectedChain(state.chains, {
        activeChainId: targetName ? undefined : state.activeChainId,
        selectedNodeName: targetName,
      });
      if (chain) await get().setActiveChain(chain);
      return;
    }
    const node = targetName
      ? state.nodes.find(n => n.name === targetName)
      : state.nodes.find(n => n.id === state.activeNodeId) ?? state.nodes[0];
    if (node) await get().setActiveNodeId(node.id);
  },

  runAutoSelectCheck: async (options) => {
    const initial = get();
    if (initial.pendingSelection) return;
    const periodic = (options?.reason ?? 'interval') === 'interval';
    if (periodic && initial.activeOutboundMode !== 'auto') return;
    if (initial.testTotal) {
      if (!periodic) set({ testSpeedMessage: '请等待当前测速完成后再优选。' });
      return;
    }
    if (initial.isAutoTesting) return;

    const scope = periodic ? initial.autoScopeSubId : initial.subscriptionFilter;
    const scopedNodes = () => getConvertibleAutoCandidates(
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
        measured.set(node, { ...node, delay, delayMethod: nodeDelayMethod(method, type), delayTestedAt: Date.now(), isAlive: delay > 0 });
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
        if (!periodic) set({ testSpeedMessage: initial.activeOutboundMode === 'auto' && !initial.activeNodeId
          ? '本轮没有测通的节点，优选仍暂停，未更改范围。'
          : '本轮没有测通的节点，已保留当前连接。' });
        return;
      }
      if (periodic && targetNode.id === initial.activeNodeId) return;
      if (isRunning && targetNode.id !== initial.activeNodeId) {
        const switched = await core.selectNode(PROXY_GROUP_SELECT, targetNode.name);
        if (superseded()) return;
        if (switched === false) {
          set({ testSpeedMessage: '代理核心未能切换节点，已保留当前选择。' });
          return;
        }
      }
      unpublishedSelection = null;
      set({
        activeOutboundMode: 'auto',
        autoScopeSubId: scope,
        activeNodeId: targetNode.id,
        activeChainId: '',
        selectedOutboundName: targetNode.name,
        pendingRecovery: null,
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

    const chainGroupName = formatChainOutboundName(chain.name);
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
    });
    // 切换范围先完成整轮优选，失败时保留原范围，不能让巡检提前使用新的筛选条件。
    if (auto) {
      void get().runAutoSelectCheck({ reason: 'scope-change' }).finally(() => {
        const current = get();
        if (current.activeOutboundMode === 'auto' && current.subscriptionFilter === subId &&
            !current.isAutoTesting && current.autoScopeSubId !== subId) {
          set({ subscriptionFilter: current.autoScopeSubId });
        }
      });
    }
  },
  addNodes: (newNodes) => {
    const current = get().nodes;
    const deduped = deduplicateNodes(newNodes, current);
    const combined = [...deduped, ...current];
    set({ nodes: combined });

    if (get().activeOutboundMode === 'node' && !get().activeNodeId && combined.length > 0) {
      void get().setActiveNodeId(combined[0].id);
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
      ...(nextServer !== target.server || nextPort !== target.port ||
        JSON.stringify(nextProtocolConfig) !== JSON.stringify(target.protocolConfig ?? {}) ? {
          delay: undefined, delayMethod: undefined, delayTestedAt: undefined,
          isAlive: undefined, downloadSpeed: undefined, downloadTest: undefined,
        } : {}),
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

    if (get().activeOutboundMode === 'auto') {
      const state = get();
      state.hydrateActiveNode(state.activeNodeId, state.selectedOutboundName, 'auto', state.autoScopeSubId);
    } else if (get().activeNodeId === id) {
      if (remaining.length) void get().setActiveNodeId(remaining[0].id);
      else {
        set({ activeNodeId: '', selectedOutboundName: '', pendingSelection: null });
        window.nexlinkAPI?.storage?.saveState({ activeNodeId: '', selectedNodeName: '' }).catch(console.error);
      }
    }

    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveNodes(remaining).catch(console.error);
    }
  },

  clearAllNodes: () => {
    set({ nodes: [], activeNodeId: '', pendingSelection: null, ...(get().activeOutboundMode !== 'chain' && { selectedOutboundName: '' }) });
    if (window.nexlinkAPI?.storage) {
      window.nexlinkAPI.storage.saveNodes([]).catch(console.error);
      if (get().activeOutboundMode !== 'auto') {
        window.nexlinkAPI.storage.saveState({ activeNodeId: '' }).catch(console.error);
      }
    }
  },
}));
