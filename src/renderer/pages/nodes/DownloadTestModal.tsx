import React, { useMemo, useState } from 'react';
import { Check, Gauge, Leaf } from 'lucide-react';
import { DOWNLOAD_MODES } from '../../../shared/constants';
import type { DownloadMode, ProxyNode } from '../../../shared/types';
import { nodeDelayMethod } from '../../../services/node/node-utils';
import { Button } from '../../components/common/Button';
import { Modal } from '../../components/common/Modal';
import { DownloadResultView, sampleSize } from './DownloadResultView';

type Scope = 'all' | 'failed' | 'untested';

export function downloadScopes(nodes: ProxyNode[]) {
  return {
    all: nodes,
    failed: nodes.filter(n => (n.downloadSpeed ?? 0) < 0),
    untested: nodes.filter(n => n.downloadSpeed === undefined),
  };
}

interface Props {
  nodes: ProxyNode[];
  single: boolean;
  method: NonNullable<ProxyNode['delayMethod']>;
  coreRunning: boolean;
  onClose: () => void;
  onStart: (targets: ProxyNode[], mode: DownloadMode) => void;
}

export const DownloadTestModal: React.FC<Props> = ({ nodes, single, method, coreRunning, onClose, onStart }) => {
  const [mode, setMode] = useState<DownloadMode>(single && nodes[0]?.downloadTest?.mode === 'light' ? 'light' : 'standard');
  const [scope, setScope] = useState<Scope>('all');
  const scopes = useMemo(() => downloadScopes(nodes), [nodes]);
  const targets = scopes[scope];
  const actual = single ? nodeDelayMethod(method, nodes[0]?.type) : method;
  const limits = DOWNLOAD_MODES[mode];
  const skipped = method === 'CONNECT' && !coreRunning;
  return (
    <Modal isOpen title={single ? '单节点测速' : '批量测速'} onClose={onClose} maxWidth="md"
      footer={<>
        <Button variant="secondary" onClick={onClose}>取消</Button>
        <Button disabled={!targets.length} onClick={() => onStart(targets, mode)}>
          {single ? '开始测速' : `测试 ${targets.length} 个节点`}
        </Button>
      </>}>
      <div className="space-y-4 text-xs text-slate-600 dark:text-slate-300">
        {single && !nodes.length && <p>节点已移除，请重新选择。</p>}
        {single && nodes[0] ? <>
          <p className="truncate font-semibold text-sm text-slate-900 dark:text-white">{nodes[0].name}</p>
          <DownloadResultView node={nodes[0]} />
        </> : !single && <label className="flex items-center gap-3">
          <span className="font-medium">测试范围</span>
          <select className="flex-1 rounded-xl p-2.5 bg-slate-50 dark:bg-dark-card border border-slate-200 dark:border-white/10"
            value={scope} onChange={e => setScope(e.target.value as Scope)}>
            <option value="all">当前筛选 · {nodes.length} 个节点</option>
            <option value="failed" disabled={!scopes.failed.length}>仅复测下载失败 · {scopes.failed.length} 个节点</option>
            <option value="untested" disabled={!scopes.untested.length}>仅测试尚无下载记录的节点 · {scopes.untested.length} 个</option>
          </select>
        </label>}
        <div className="grid grid-cols-2 gap-3">
          {(['standard', 'light'] as const).map(value => {
            const limits = DOWNLOAD_MODES[value];
            const Icon = value === 'light' ? Leaf : Gauge;
            return <button key={value} aria-pressed={mode === value} onClick={() => setMode(value)}
              className={`rounded-xl p-3 border text-left ${value === mode
                ? 'border-blue-500 text-blue-700 bg-blue-50 dark:bg-blue-500/10 dark:text-blue-300'
                : 'border-slate-200 dark:border-white/10 hover:border-blue-400'}`}>
              <span className="flex items-center gap-1.5 mb-2 font-bold"><Icon size={15}/>{limits.label}
                {mode === value && <Check size={14} className="ml-auto" />}</span>
              每节点 {sampleSize(limits.bytes)} 或 {limits.windowMs / 1000} 秒
            </button>;
          })}
        </div>
        <div className="rounded-xl bg-slate-50 dark:bg-white/5 p-3.5 space-y-1.5 leading-relaxed">
          <p>按每个节点取一份完整样本估算，合计约 <strong className="text-slate-900 dark:text-white">{sampleSize(targets.length * limits.bytes)}</strong>。</p>
          <p>{mode === 'light' ? '仅测试 Cloudflare，不自动重试。短样本波动较大。'
            : '优先测试 Cloudflare，失败时依次尝试 Hetzner、OVH。'}实际流量受速度、协议开销{mode === 'standard' && '和重试'}影响。</p>
          <p>{skipped ? '核心未运行，将跳过 CONNECT 延迟测试。' :
            `先测 ${actual} 延迟${!single && method === 'TCP' ? '（纯 UDP 节点使用 ICMP）' : ''}。`}
            独立核心逐个下载，达到采样量或时间即停止。</p>
        </div>
      </div>
    </Modal>
  );
};
