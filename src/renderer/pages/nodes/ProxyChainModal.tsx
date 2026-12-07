import React from 'react';
import { Modal } from '../../components/common/Modal';
import { Button } from '../../components/common/Button';
import { getNodeCountry } from '../../../services/parser/country';
import type { ProxyNode } from '../../../shared/types';

interface ProxyChainModalProps {
  isOpen: boolean;
  editingChainId: string | null;
  chainName: string;
  chainEntryId: string;
  chainExitId: string;
  chainEnabled: boolean;
  nodes: ProxyNode[];
  onClose: () => void;
  onSave: () => void;
  onChangeName: (name: string) => void;
  onChangeEntryId: (id: string) => void;
  onChangeExitId: (id: string) => void;
  onChangeEnabled: (enabled: boolean) => void;
}

/**
 * 链式代理新建 / 编辑模态弹窗
 */
export const ProxyChainModal: React.FC<ProxyChainModalProps> = ({
  isOpen,
  editingChainId,
  chainName,
  chainEntryId,
  chainExitId,
  chainEnabled,
  nodes,
  onClose,
  onSave,
  onChangeName,
  onChangeEntryId,
  onChangeExitId,
  onChangeEnabled,
}) => {
  if (!isOpen) return null;

  const validNodes = nodes.filter((n) => n.server && n.port);

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      title={editingChainId ? '编辑链式代理' : '新建链式代理 (多跳中继跳板)'}
      maxWidth="lg"
      footer={
        <div className="flex items-center justify-end gap-2.5">
          <Button variant="secondary" size="md" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="md" onClick={onSave}>
            保存并即时生效
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 text-xs">
        <div className="p-3.5 rounded-xl bg-blue-50/60 dark:bg-blue-500/10 border border-blue-500/20 text-slate-600 dark:text-slate-300 leading-relaxed">
          链式代理将客户端流量依次转发至前置节点与落地节点。推荐将「香港/台湾/日本等低延迟 IPLC/专线节点」选为前置跳板，将「美国/欧洲/新加坡等解锁节点」选为落地出口。
        </div>

        <div>
          <label className="text-xs font-bold text-slate-700 dark:text-slate-200 block mb-1.5">
            链式代理自定义名称
          </label>
          <input
            type="text"
            placeholder="例如: 🇭🇰 香港专线 ➔ 🇺🇸 美国原生"
            value={chainName}
            onChange={(e) => onChangeName(e.target.value)}
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-xs font-semibold text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500/30 select-text cursor-text"
          />
        </div>

        <div>
          <label className="text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center justify-between mb-1.5">
            <span className="flex items-center gap-1.5 text-blue-600 dark:text-blue-400">
              <span>第 1 跳 · 前置入口节点 (国内直连跳板)</span>
            </span>
            <span className="text-[11px] text-slate-400 font-normal">建议选择延迟最低的专线节点</span>
          </label>
          <select
            value={chainEntryId}
            onChange={(e) => {
              const newEntry = e.target.value;
              onChangeEntryId(newEntry);
              const entryN = nodes.find((n) => n.id === newEntry);
              const exitN = nodes.find((n) => n.id === chainExitId);
              if (entryN && exitN) {
                onChangeName(`${entryN.name} ➔ ${exitN.name}`);
              }
            }}
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-xs text-slate-800 dark:text-slate-200 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <option value="" disabled>
              请选择前置入口节点...
            </option>
            {validNodes.map((n) => {
              const { countryCode } = getNodeCountry(n);
              return (
                <option key={n.id} value={n.id}>
                  [{countryCode}] {n.name} ({n.type.toUpperCase()} ·{' '}
                  {n.delay && n.delay > 0 ? `${n.delay}ms` : '未测速'})
                </option>
              );
            })}
          </select>
        </div>

        <div>
          <label className="text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center justify-between mb-1.5">
            <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
              <span>第 2 跳 · 落地出口节点 (目标地区解锁)</span>
            </span>
            <span className="text-[11px] text-slate-400 font-normal">
              负责对外伪装与流媒体/ChatGPT 解锁
            </span>
          </label>
          <select
            value={chainExitId}
            onChange={(e) => {
              const newExit = e.target.value;
              onChangeExitId(newExit);
              const entryN = nodes.find((n) => n.id === chainEntryId);
              const exitN = nodes.find((n) => n.id === newExit);
              if (entryN && exitN) {
                onChangeName(`${entryN.name} ➔ ${exitN.name}`);
              }
            }}
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 text-xs text-slate-800 dark:text-slate-200 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <option value="" disabled>
              请选择落地出口节点...
            </option>
            {validNodes.map((n) => {
              const { countryCode } = getNodeCountry(n);
              return (
                <option key={n.id} value={n.id}>
                  [{countryCode}] {n.name} ({n.type.toUpperCase()} ·{' '}
                  {n.delay && n.delay > 0 ? `${n.delay}ms` : '未测速'})
                </option>
              );
            })}
          </select>
        </div>

        <div className="flex items-center justify-between p-3.5 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10">
          <div>
            <span className="font-bold text-slate-800 dark:text-slate-200 block text-xs">
              立即启用该链式代理
            </span>
            <span className="text-[11px] text-slate-400 mt-0.5 block">
              启用后将自动写入 Mihomo 核心并加入策略组出站选择池
            </span>
          </div>
          <input
            type="checkbox"
            checked={chainEnabled}
            onChange={(e) => onChangeEnabled(e.target.checked)}
            className="w-4 h-4 text-blue-600 rounded focus:ring-blue-500 cursor-pointer"
          />
        </div>
      </div>
    </Modal>
  );
};
