import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CheckSquare, RefreshCw, Search, ShieldCheck, Square } from 'lucide-react';
import { Modal } from '../../components/common/Modal';
import { Button } from '../../components/common/Button';
import { confirmDialog } from '../../components/common/ConfirmDialog';
import type { UwpAppItem } from '../../../shared/types';

interface UwpExemptModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Windows UWP 沙盒应用回环免流管理弹窗
 */
export const UwpExemptModal: React.FC<UwpExemptModalProps> = ({ isOpen, onClose }) => {
  const [uwpApps, setUwpApps] = useState<UwpAppItem[]>([]);
  const [uwpLoading, setUwpLoading] = useState(false);
  const [uwpSearch, setUwpSearch] = useState('');
  const [selectedSids, setSelectedSids] = useState<Set<string>>(new Set());
  const [uwpMessage, setUwpMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [isSavingUwp, setIsSavingUwp] = useState(false);

  const msgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  const scheduleClearMessage = useCallback(() => {
    if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
    msgTimerRef.current = setTimeout(() => {
      msgTimerRef.current = null;
      setUwpMessage(null);
    }, 3500);
  }, []);

  const loadUwpApps = useCallback(async () => {
    if (!window.nexlinkAPI?.system?.getUwpApps) return;
    setUwpLoading(true);
    try {
      const res = await window.nexlinkAPI.system.getUwpApps();
      if (Array.isArray(res)) {
        setUwpApps(res);
        const exempts = new Set<string>();
        res.forEach((app: UwpAppItem) => {
          if (app.isExempt) exempts.add(app.sid);
        });
        setSelectedSids(exempts);
      }
    } catch (err) {
      console.error('获取 UWP 应用列表失败:', err);
    } finally {
      setUwpLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      void loadUwpApps();
    }
  }, [isOpen, loadUwpApps]);

  const toggleUwpSelect = (sid: string) => {
    setSelectedSids((prev) => {
      const next = new Set(prev);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  };

  const filteredUwpApps = uwpApps.filter((app) => {
    const q = uwpSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      app.displayName.toLowerCase().includes(q) ||
      app.packageFamilyName.toLowerCase().includes(q) ||
      app.sid.toLowerCase().includes(q)
    );
  });

  const handleSelectAllFiltered = () => {
    setSelectedSids((prev) => {
      const next = new Set(prev);
      filteredUwpApps.forEach((a) => next.add(a.sid));
      return next;
    });
  };

  const handleDeselectAllFiltered = () => {
    setSelectedSids((prev) => {
      const next = new Set(prev);
      filteredUwpApps.forEach((a) => next.delete(a.sid));
      return next;
    });
  };

  const handleInvertFiltered = () => {
    setSelectedSids((prev) => {
      const next = new Set(prev);
      filteredUwpApps.forEach((a) => {
        if (next.has(a.sid)) next.delete(a.sid);
        else next.add(a.sid);
      });
      return next;
    });
  };

  const handleExemptAll = async () => {
    if (!window.nexlinkAPI?.system?.exemptAllUwp) return;
    setIsSavingUwp(true);
    try {
      const res = await window.nexlinkAPI.system.exemptAllUwp();
      if (res.success) {
        setUwpMessage({ text: '已一键全部豁免 Windows UWP 应用回环访问', type: 'success' });
        await loadUwpApps();
      } else {
        setUwpMessage({ text: `操作失败: ${res.error || '未知错误'}`, type: 'error' });
      }
    } catch (err: any) {
      setUwpMessage({ text: `操作失败: ${err.message}`, type: 'error' });
    } finally {
      setIsSavingUwp(false);
      scheduleClearMessage();
    }
  };

  const handleClearAll = async () => {
    if (!window.nexlinkAPI?.system?.clearAllUwp) return;
    const ok = await confirmDialog({
      title: '清空 UWP 回环豁免',
      message: '确定要清空所有 UWP 应用的回环豁免吗？所有 UWP 沙盒应用将恢复默认网络隔离。',
      confirmText: '清空豁免',
      danger: true,
    });
    if (!ok) return;
    setIsSavingUwp(true);
    try {
      const res = await window.nexlinkAPI.system.clearAllUwp();
      if (res.success) {
        setUwpMessage({ text: '已清空所有应用豁免', type: 'success' });
        await loadUwpApps();
      } else {
        setUwpMessage({ text: `操作失败: ${res.error || '未知错误'}`, type: 'error' });
      }
    } catch (err: any) {
      setUwpMessage({ text: `操作失败: ${err.message}`, type: 'error' });
    } finally {
      setIsSavingUwp(false);
      scheduleClearMessage();
    }
  };

  const handleSaveUwp = async () => {
    if (!window.nexlinkAPI?.system?.saveUwpApps) return;
    setIsSavingUwp(true);
    try {
      const res = await window.nexlinkAPI.system.saveUwpApps(Array.from(selectedSids));
      if (res.success) {
        setUwpMessage({ text: 'UWP 应用回环豁免设置已保存并生效！', type: 'success' });
        await loadUwpApps();
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        closeTimerRef.current = setTimeout(() => {
          closeTimerRef.current = null;
          onClose();
          setUwpMessage(null);
        }, 900);
      } else {
        setUwpMessage({ text: `保存失败: ${res.error || '未知错误'}`, type: 'error' });
      }
    } catch (err: any) {
      setUwpMessage({ text: `保存失败: ${err.message}`, type: 'error' });
    } finally {
      setIsSavingUwp(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Windows UWP 沙盒应用回环免流管理"
      maxWidth="2xl"
      footer={
        <div className="flex items-center justify-between w-full">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadUwpApps()}
            disabled={uwpLoading || isSavingUwp}
            className="text-xs flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${uwpLoading ? 'animate-spin' : ''}`} />
            重新扫描应用
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onClose} className="text-xs">
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleSaveUwp()}
              disabled={isSavingUwp}
              className="text-xs flex items-center gap-1.5"
            >
              {isSavingUwp ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              保存并生效
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-3 select-none">
        <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-xs text-blue-700 dark:text-blue-300 flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 text-blue-500 shrink-0 mt-0.5" />
          <div className="leading-relaxed">
            Windows 系统对所有 Microsoft Store 及 UWP 应用强制实施 AppContainer 沙盒隔离，默认禁止访问本地 127.0.0.1 端口。勾选需要访问代理的应用，或直接点击下方“一键全部豁免”即可解决无法联网的问题。
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10">
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleExemptAll()}
              disabled={isSavingUwp}
              className="text-xs px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
            >
              一键全部豁免 (推荐)
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleClearAll()}
              disabled={isSavingUwp}
              className="text-xs px-2.5 py-1 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 border-rose-200 dark:border-rose-500/20"
            >
              清空豁免
            </Button>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 font-medium">
            共 <span className="font-bold text-slate-700 dark:text-slate-200">{uwpApps.length}</span> 个应用，已生效豁免{' '}
            <span className="font-bold text-emerald-600 dark:text-emerald-400">
              {uwpApps.filter((a) => a.isExempt).length}
            </span>{' '}
            个 (待保存已勾选 {selectedSids.size} 个)
          </div>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={uwpSearch}
              onChange={(e) => setUwpSearch(e.target.value)}
              placeholder="搜索应用名称或包名..."
              className="w-full pl-9 pr-3 py-1.5 text-xs rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-inherit focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            />
          </div>
          <div className="flex items-center gap-1.5 shrink-0 text-xs">
            <button
              type="button"
              onClick={handleSelectAllFiltered}
              className="px-2 py-1 rounded-lg text-slate-600 dark:text-slate-400 hover:text-blue-600 hover:bg-slate-200/60 dark:hover:bg-white/10 font-medium transition-colors cursor-pointer"
            >
              全选
            </button>
            <button
              type="button"
              onClick={handleDeselectAllFiltered}
              className="px-2 py-1 rounded-lg text-slate-600 dark:text-slate-400 hover:text-blue-600 hover:bg-slate-200/60 dark:hover:bg-white/10 font-medium transition-colors cursor-pointer"
            >
              全不选
            </button>
            <button
              type="button"
              onClick={handleInvertFiltered}
              className="px-2 py-1 rounded-lg text-slate-600 dark:text-slate-400 hover:text-blue-600 hover:bg-slate-200/60 dark:hover:bg-white/10 font-medium transition-colors cursor-pointer"
            >
              反选
            </button>
          </div>
        </div>

        {uwpMessage && (
          <div
            className={`p-2.5 rounded-xl text-xs font-semibold text-center animate-in fade-in ${
              uwpMessage.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-500/20'
                : 'bg-rose-50 dark:bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-500/20'
            }`}
          >
            {uwpMessage.text}
          </div>
        )}

        <div className="max-h-[360px] overflow-y-auto rounded-xl border border-slate-200/80 dark:border-white/10 divide-y divide-slate-100 dark:divide-white/5 bg-slate-50/50 dark:bg-black/20">
          {uwpLoading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-slate-400">
              <RefreshCw className="w-5 h-5 animate-spin text-blue-500" />
              <span className="text-xs">正在极速扫描已安装的 UWP 应用...</span>
            </div>
          ) : filteredUwpApps.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              {uwpSearch ? '未找到匹配的 UWP 应用' : '暂未扫描到 UWP 应用'}
            </div>
          ) : (
            filteredUwpApps.map((app) => {
              const isChecked = selectedSids.has(app.sid);
              return (
                <div
                  key={app.sid}
                  onClick={() => toggleUwpSelect(app.sid)}
                  className={`flex items-center justify-between p-2.5 transition-colors cursor-pointer select-none hover:bg-blue-500/[0.04] ${
                    isChecked ? 'bg-blue-500/[0.06] dark:bg-blue-500/10' : ''
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0 pr-3">
                    <div className="shrink-0 text-blue-600 dark:text-blue-400">
                      {isChecked ? (
                        <CheckSquare className="w-4.5 h-4.5" />
                      ) : (
                        <Square className="w-4.5 h-4.5 text-slate-400" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                        {app.displayName}
                      </div>
                      <div
                        className="text-[11px] font-mono text-slate-400 truncate mt-0.5"
                        title={app.packageFamilyName}
                      >
                        {app.packageFamilyName}
                      </div>
                    </div>
                  </div>
                  <div className="shrink-0 flex items-center gap-1.5">
                    {app.isExempt ? (
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-bold border border-emerald-200/50 dark:border-emerald-500/20">
                        已豁免
                      </span>
                    ) : (
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-slate-100 dark:bg-white/5 text-slate-400 font-medium">
                        隔离中
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
};
