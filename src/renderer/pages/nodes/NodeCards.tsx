import React from 'react';
import { ArrowDown, Check, Info, RefreshCw, Trash2 } from 'lucide-react';
import { Badge } from '../../components/common/Badge';
import { CountryFlag } from '../../components/common/CountryFlag';
import { getLatencyColor } from '../../styles/theme';
import { getNodeCountry } from '../../../services/parser/country';
import type { ProxyNode } from '../../../shared/types';
import { downloadSummary, formatDownloadSpeedText, testedTime } from './DownloadResultView';

export { formatDownloadSpeedText };

function NodeAddress({ node }: { node: ProxyNode }) {
  const stamp = testedTime(node.downloadTest?.testedAt);
  return <div className="flex items-center gap-1 min-w-0">
    <span className="truncate">{node.server}:{node.port}</span>
    {node.downloadSpeed !== undefined && <span title={downloadSummary(node.downloadTest)}
      className="ml-auto text-[10px] shrink-0">{stamp.replace(/^\d{4}\//, '').replace(/:\d{2}$/, '')}</span>}
  </div>;
}

function getSpeedPillStyle(bps?: number): string {
  if (typeof bps !== 'number') {
    return 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-white/10 dark:text-slate-300 dark:border-white/10';
  }
  if (bps < 0) {
    return 'bg-rose-50 text-rose-600 border-rose-200 dark:bg-rose-500/15 dark:text-rose-400 dark:border-rose-500/30';
  }
  if (bps >= 5 * 1024 * 1024) {
    return 'bg-emerald-50 text-emerald-600 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-400 dark:border-emerald-500/30';
  }
  if (bps >= 1024 * 1024) {
    return 'bg-blue-50 text-blue-600 border-blue-200 dark:bg-blue-500/15 dark:text-blue-400 dark:border-blue-500/30';
  }
  return 'bg-amber-50 text-amber-600 border-amber-200 dark:bg-amber-500/15 dark:text-amber-400 dark:border-amber-500/30';
}

export interface SpeedPillProps {
  queued?: boolean;
  downloadSpeed?: number;
  test?: ProxyNode['downloadTest'];
  isTesting: boolean;
  onClick: (e: React.MouseEvent) => void;
  title?: string;
}

export const SpeedPill: React.FC<SpeedPillProps> = React.memo(
  ({ downloadSpeed, test, isTesting, queued, onClick, title }) => {
    if (isTesting) {
      return (
        <span onClick={e => e.stopPropagation()} className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400 border border-blue-200/60 dark:border-blue-500/30 whitespace-nowrap shrink-0 select-none">
          <ArrowDown className="w-3 h-3 animate-bounce" />
          <span className="text-[10px]">测速中...</span>
        </span>
      );
    }

    if (queued) {
      return <span className="text-[11px] text-slate-400 shrink-0" onClick={e => e.stopPropagation()}>等待下载</span>;
    }
    return (
      <span
        onClick={onClick}
        title={[downloadSpeed !== undefined && downloadSummary(test), title || '点击选择下载测速方式'].filter(Boolean).join('\n')}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold tabular-nums border cursor-pointer hover:opacity-80 transition-opacity whitespace-nowrap shrink-0 ${getSpeedPillStyle(
          downloadSpeed
        )}`}
      >
        <ArrowDown className="w-3 h-3 shrink-0" />
        <span>{formatDownloadSpeedText(downloadSpeed, test)}</span>
      </span>
    );
  }
);

SpeedPill.displayName = 'SpeedPill';

export interface NodeItemProps {
  node: ProxyNode;
  isSelected: boolean;
  isAutoActiveNode?: boolean;
  isNodeTesting: boolean;
  isNodeSpeedTesting: boolean;
  queued: boolean;
  testsBusy: boolean;
  delayTestMethod: 'TCP' | 'ICMP' | 'CONNECT';
  onSelect: (nodeId: string) => void;
  onInspect: (node: ProxyNode) => void;
  onTestDelay: (nodeId: string) => void;
  onTestSpeed: (nodeId: string) => void;
  onDelete: (node: ProxyNode) => void;
}

const NodeLatencyPill: React.FC<{
  delay?: number;
  source?: ProxyNode['delayMethod'];
  isTesting: boolean;
  delayTestMethod: 'TCP' | 'ICMP' | 'CONNECT';
  compact?: boolean;
  onClick: (e: React.MouseEvent) => void;
}> = ({ delay, source, isTesting, delayTestMethod, compact = false, onClick }) => {
  if (isTesting) {
    return (
      <span
        onClick={e => e.stopPropagation()}
        className={`inline-flex items-center gap-1.5 ${
          compact ? 'px-2 text-[11px]' : 'px-2.5 text-xs font-mono'
        } py-0.5 rounded-full font-bold bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400 border border-blue-200/60 dark:border-blue-500/30 shadow-2xs select-none whitespace-nowrap shrink-0`}
      >
        <span className="flex items-center gap-0.5">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '0ms' }} />
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '150ms' }} />
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '300ms' }} />
        </span>
        <span className={`text-[10px] ${compact ? 'tracking-tight ml-0.5' : 'ml-0.5'}`}>测速中...</span>
      </span>
    );
  }

  const latency = getLatencyColor(delay);
  return (
    <span
      onClick={onClick}
      title={`${source ? `上次测试使用 ${source}，` : ''}点击单独测试延迟 (${delayTestMethod})`}
      className={`inline-flex items-center gap-1.5 ${
        compact ? 'px-2 text-[11px]' : 'px-2.5 text-xs font-mono'
      } py-0.5 rounded-full font-bold tabular-nums border cursor-pointer hover:opacity-80 transition-opacity whitespace-nowrap shrink-0 ${latency.bg} ${latency.text} ${latency.border}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${latency.dot}`} />
      {source && source !== delayTestMethod && <span className="text-[10px]">{source}</span>}
      {delay === undefined ? '测延迟' : delay < 0 ? '失败' : `${delay} ms`}
    </span>
  );
};

const NodeActions: React.FC<{
  node: ProxyNode;
  isBusy: boolean;
  testsBusy: boolean;
  delayTestMethod: 'TCP' | 'ICMP' | 'CONNECT';
  onTestSpeed: (nodeId: string) => void;
  onInspect: (node: ProxyNode) => void;
  onDelete: (node: ProxyNode) => void;
}> = ({
  node,
  isBusy,
  testsBusy,
  delayTestMethod,
  onTestSpeed,
  onInspect,
  onDelete,
}) => (
  <div
    className={`flex items-center justify-end gap-0.5 shrink-0 transition-opacity ${
      isBusy ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
    }`}
  >
    <button
      onClick={(e) => {
        e.stopPropagation();
        onTestSpeed(node.id);
      }}
      disabled={isBusy || testsBusy}
      className="p-1 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-white/10 disabled:opacity-40 transition-colors"
      title={`选择测速方式，测试此节点延迟 (${delayTestMethod}) 与下载速度`}
    >
      <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin text-blue-500' : ''}`} />
    </button>
    <button
      onClick={(e) => {
        e.stopPropagation();
        onInspect(node);
      }}
      className="p-1 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-white/10 transition-colors"
      title="查看节点参数与测速详情"
    >
      <Info className="w-3.5 h-3.5" />
    </button>
    <button
      onClick={(e) => {
        e.stopPropagation();
        onDelete(node);
      }}
      className="p-1 rounded-lg text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition-colors"
      title="删除节点"
    >
      <Trash2 className="w-3.5 h-3.5" />
    </button>
  </div>
);

export const NodeGridCard: React.FC<NodeItemProps> = React.memo(
  ({
    node,
    isSelected,
    isAutoActiveNode = false,
    isNodeTesting,
    isNodeSpeedTesting,
    queued,
    testsBusy,
    delayTestMethod,
    onSelect,
    onInspect,
    onTestDelay,
    onTestSpeed,
    onDelete,
  }) => {
    const { countryCode: displayCountry } = getNodeCountry(node);
    const isBusy = isNodeTesting || isNodeSpeedTesting;

    return (
      <div
        onClick={() => onSelect(node.id)}
        onDoubleClick={() => onInspect(node)}
        className={`p-4 min-h-[146px] rounded-[20px] transition-all duration-200 cursor-pointer relative group flex flex-col justify-between select-none ${
          isSelected
            ? 'bg-blue-50/30 dark:bg-blue-500/10 border-2 border-blue-500 shadow-[0_4px_20px_rgba(37,99,235,0.12)]'
            : 'glow-card bg-white dark:bg-[#181c26] shadow-[0_2px_14px_rgba(0,0,0,0.025)]'
        }`}
      >
        <div>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge protocol={node.type} />
              <span className="px-2 py-0.5 rounded-md text-xs font-bold bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-300 flex items-center gap-1.5 shadow-2xs">
                <CountryFlag countryCode={displayCountry} />
                <span>{displayCountry}</span>
              </span>
            </div>

            {isSelected ? (
              <span className="w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center shadow-sm">
                <Check className="w-3 h-3 stroke-[3]" />
              </span>
            ) : isAutoActiveNode ? (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-200/70 dark:border-emerald-500/30">
                优选生效中
              </span>
            ) : null}
          </div>

          <h3
            className={`text-sm font-bold mt-2.5 line-clamp-1 transition-colors ${
              isSelected ? 'text-blue-600 dark:text-blue-400 font-extrabold' : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {node.name}
          </h3>

          <div className="text-xs text-slate-400 truncate mt-1 tabular-nums">
            <NodeAddress node={node} />
          </div>
        </div>

        <div className="mt-3.5 pt-2.5 border-t border-slate-100 dark:border-white/5 flex items-center justify-between text-xs gap-1.5">
          <div className="flex items-center gap-1.5 flex-nowrap min-w-0">
            <NodeLatencyPill
              delay={node.delay}
              source={node.delayMethod}
              isTesting={isNodeTesting}
              delayTestMethod={delayTestMethod}
              compact
              onClick={(e) => {
                e.stopPropagation();
                onTestDelay(node.id);
              }}
            />
            <SpeedPill
              downloadSpeed={node.downloadSpeed} test={node.downloadTest}
              isTesting={isNodeSpeedTesting}
              queued={queued}
              onClick={(e) => {
                e.stopPropagation();
                onTestSpeed(node.id);
              }}
            />
          </div>

          <NodeActions
            node={node}
            isBusy={isBusy}
            testsBusy={testsBusy}
            delayTestMethod={delayTestMethod}
            onTestSpeed={onTestSpeed}
            onInspect={onInspect}
            onDelete={onDelete}
          />
        </div>
      </div>
    );
  }
);

NodeGridCard.displayName = 'NodeGridCard';

export const NodeListRow: React.FC<NodeItemProps> = React.memo(
  ({
    node,
    isSelected,
    isNodeTesting,
    isNodeSpeedTesting,
    queued,
    testsBusy,
    delayTestMethod,
    onSelect,
    onInspect,
    onTestDelay,
    onTestSpeed,
    onDelete,
  }) => {
    const { countryCode: displayCountry } = getNodeCountry(node);
    const isBusy = isNodeTesting || isNodeSpeedTesting;

    return (
      <div
        onClick={() => onSelect(node.id)}
        onDoubleClick={() => onInspect(node)}
        className={`px-4 py-3 min-h-[52px] rounded-2xl transition-all duration-200 cursor-pointer select-none group grid grid-cols-[24px_minmax(0,1.4fr)_116px_minmax(0,1.2fr)_auto_88px] items-center gap-3 ${
          isSelected
            ? 'bg-blue-50/40 dark:bg-blue-500/10 border-2 border-blue-500 shadow-[0_4px_18px_rgba(37,99,235,0.12)]'
            : 'glow-card bg-white dark:bg-[#181c26] shadow-[0_2px_14px_rgba(0,0,0,0.025)]'
        }`}
      >
        <div className="flex items-center justify-center">
          {isSelected ? (
            <span className="w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center shadow-sm">
              <Check className="w-3 h-3 stroke-[3]" />
            </span>
          ) : (
            <span className="w-2.5 h-2.5 rounded-full bg-slate-300 dark:bg-slate-600" />
          )}
        </div>

        <div className="flex items-center gap-2.5 min-w-0">
          <CountryFlag countryCode={displayCountry} />
          <span
            className={`text-xs font-bold truncate ${
              isSelected ? 'text-blue-600 dark:text-blue-400 font-extrabold' : 'text-slate-800 dark:text-slate-100'
            }`}
          >
            {node.name}
          </span>
        </div>

        <div className="flex items-center gap-1.5 whitespace-nowrap">
          <Badge protocol={node.type} />
          <span className="text-[11px] font-bold text-slate-400 font-mono">{displayCountry}</span>
        </div>

        <div className="text-slate-500 dark:text-slate-400 text-xs font-mono truncate">
          <NodeAddress node={node} />
        </div>

        <div className="flex justify-end items-center gap-1.5">
          <NodeLatencyPill
            delay={node.delay}
            source={node.delayMethod}
            isTesting={isNodeTesting}
            delayTestMethod={delayTestMethod}
            onClick={(e) => {
              e.stopPropagation();
              onTestDelay(node.id);
            }}
          />
          <SpeedPill
            downloadSpeed={node.downloadSpeed} test={node.downloadTest}
            isTesting={isNodeSpeedTesting}
            queued={queued}
            onClick={(e) => {
              e.stopPropagation();
              onTestSpeed(node.id);
            }}
          />
        </div>

        <NodeActions
          node={node}
          isBusy={isBusy}
          testsBusy={testsBusy}
          delayTestMethod={delayTestMethod}
          onTestSpeed={onTestSpeed}
          onInspect={onInspect}
          onDelete={onDelete}
        />
      </div>
    );
  }
);

NodeListRow.displayName = 'NodeListRow';
