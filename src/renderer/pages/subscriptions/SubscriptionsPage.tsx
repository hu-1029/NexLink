import React, { useState, useRef, useEffect } from 'react';
import { Card } from '../../components/common/Card';
import { Button } from '../../components/common/Button';
import { Switch } from '../../components/common/Switch';
import { Modal } from '../../components/common/Modal';
import { showToast } from '../../components/common/Toast';
import { confirmDialog } from '../../components/common/ConfirmDialog';
import { useProfileStore } from '../../store/useProfileStore';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Clipboard,
  Copy,
  Edit3,
  ExternalLink,
  Layers,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { ProfileItem } from '../../../shared/types';

const DEFAULT_AUTO_UPDATE_MINUTES = 1440;

const AUTO_UPDATE_OPTIONS: Array<{ label: string; minutes: number }> = [
  { label: '关闭', minutes: 0 },
  { label: '6 小时', minutes: 360 },
  { label: '12 小时', minutes: 720 },
  { label: '24 小时', minutes: 1440 },
  { label: '48 小时', minutes: 2880 },
  { label: '7 天', minutes: 10080 },
];

function formatAutoUpdateInterval(minutes?: number): string {
  if (!minutes || minutes <= 0) return '关闭';
  if (minutes === 10080) return '每 7 天';
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

function isValidHttpUrl(raw: string): boolean {
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 区分单行远程订阅 URL 与代理节点分享链接（避免多行节点列表或 http://user:pass@host:port 代理节点被误判为远程订阅）
 */
function isRemoteSubscriptionInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (/[\r\n]/.test(trimmed)) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const hasAuth = Boolean(parsed.username || parsed.password);
    const isRootPath = !parsed.pathname || parsed.pathname === '/';
    // 明确携带账密凭证且无订阅路径的 http(s)://user:pass@host:port(#备注) 视为代理节点而非远程订阅
    if (hasAuth && isRootPath && !parsed.search) {
      return false;
    }
  } catch {
    // 非标准 URL（如 Base64 编码 authority 的 http://base64(user:pass@host:port)#name）不作为远程订阅
    return false;
  }
  return true;
}

export const SubscriptionsPage: React.FC = () => {
  const {
    subscriptions,
    activeSubscriptionId,
    setActiveSubscription,
    toggleSubscriptionEnabled,
    updateSubscription,
    updateAllSubscriptions,
    addSubscription,
    editSubscription,
    deleteSubscription,
    isUpdatingAll,
  } = useProfileStore();

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newSubName, setNewSubName] = useState('');
  const [newSubUrl, setNewSubUrl] = useState('');
  const [newSubInterval, setNewSubInterval] = useState<number>(DEFAULT_AUTO_UPDATE_MINUTES);
  const [detectedSummary, setDetectedSummary] = useState<{
    type: 'remote' | 'nodes' | 'file' | 'unknown';
    count: number;
    protocolText?: string;
    suggestion?: string;
  } | null>(null);

  // 编辑订阅弹窗状态
  const [editingSub, setEditingSub] = useState<ProfileItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editInterval, setEditInterval] = useState<number>(0);
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewReqIdRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);
  const newSubNameRef = useRef<string>('');
  newSubNameRef.current = newSubName;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (previewTimerRef.current) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
  }, []);

  const isLocalFilePathInput = (trimmed: string): boolean => {
    if (/[\r\n]/.test(trimmed)) return false;
    return /^[a-zA-Z]:\\|^\\\\/.test(trimmed) || /\.(?:ya?ml|json)$/i.test(trimmed);
  };

  const handleUrlChange = (val: string) => {
    setNewSubUrl(val);
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    const reqId = ++previewReqIdRef.current;

    const trimmed = val.trim();
    if (!trimmed) {
      setDetectedSummary(null);
      return;
    }

    // 1. 远程 HTTP/HTTPS 订阅（同步即时识别，排除多行节点列表与 http(s)://user:pass@host:port 单节点代理）
    if (isRemoteSubscriptionInput(trimmed)) {
      let domain = '远程订阅';
      try {
        const u = new URL(trimmed);
        domain = u.hostname;
      } catch (_e) {
        void _e;
      }
      const suggestion = `专线订阅 (${domain})`;
      setDetectedSummary({
        type: 'remote',
        count: 0,
        suggestion,
      });
      if (!newSubNameRef.current.trim()) {
        setNewSubName(suggestion);
      }
      return;
    }

    // 2. 本地文件路径（同步即时识别，不走 IPC）
    if (isLocalFilePathInput(trimmed)) {
      const fileName = trimmed.split(/[\\/]/).pop() || '本地配置';
      setDetectedSummary({
        type: 'file',
        count: 0,
        suggestion: fileName,
      });
      if (!newSubNameRef.current.trim()) {
        setNewSubName(fileName);
      }
      return;
    }

    // 3. 单节点或多协议节点链接 / Base64 订阅包 / Clash YAML / Sing-box JSON：防抖 250ms 后交由主进程预览解析
    previewTimerRef.current = setTimeout(async () => {
      previewTimerRef.current = null;
      try {
        const res = await window.nexlinkAPI?.subscriptions?.previewParse?.(trimmed);
        if (!isMountedRef.current || previewReqIdRef.current !== reqId) return;

        if (res && res.count > 0) {
          const protocols = res.protocols.join('/');
          const autoName =
            res.count === 1
              ? res.firstNodeName || `${protocols || '自定义'} 节点`
              : `自定义节点集 (${res.count}个节点)`;
          setDetectedSummary({
            type: 'nodes',
            count: res.count,
            protocolText: protocols || res.format,
            suggestion: autoName,
          });
          if (!newSubNameRef.current.trim()) {
            setNewSubName(autoName);
          }
          return;
        }
      } catch (_err) {
        void _err;
      }

      if (!isMountedRef.current || previewReqIdRef.current !== reqId) return;
      setDetectedSummary({
        type: 'unknown',
        count: 0,
      });
    }, 250);
  };

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        handleUrlChange(text);
      }
    } catch {
      showToast({
        type: 'info',
        title: '无法读取剪贴板',
        message: '无法直接读取系统剪贴板，请在输入框内使用 Ctrl+V 手动粘贴。',
      });
    }
  };

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = newSubUrl.trim();
    if (!trimmedUrl) return;

    const isHttp = isRemoteSubscriptionInput(trimmedUrl);
    if (isHttp && !isValidHttpUrl(trimmedUrl)) {
      showToast({
        type: 'error',
        title: '订阅地址无效',
        message: '请输入合法的 http:// 或 https:// 订阅地址',
      });
      return;
    }

    const isPath = /^[a-zA-Z]:\\|^\\\\/.test(trimmedUrl);
    const rawName = newSubName.trim() || detectedSummary?.suggestion || '自定义订阅源';
    if (newSubName.trim().length > 100) {
      showToast({
        type: 'error',
        title: '名称过长',
        message: '订阅名称长度不能超过 100 个字符',
      });
      return;
    }
    const finalName = rawName.slice(0, 100);
    const intervalToSave = isHttp ? newSubInterval : undefined;

    // 立即关闭弹窗并清空表单，避免阻塞等待远程订阅下载与核心热重载导致界面卡顿
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    previewReqIdRef.current++;
    setNewSubName('');
    setNewSubUrl('');
    setNewSubInterval(DEFAULT_AUTO_UPDATE_MINUTES);
    setDetectedSummary(null);
    setIsAddModalOpen(false);

    // 后台异步入库并拉取节点（主进程会立刻推送“更新中”状态并在拉取完成后自动刷新列表）
    addSubscription({
      name: finalName,
      type: isHttp ? 'remote' : 'local',
      url: isHttp ? trimmedUrl : undefined,
      filePath: isPath ? trimmedUrl : undefined,
      rawContent: !isHttp && !isPath ? trimmedUrl : undefined,
      ...(intervalToSave !== undefined ? { autoUpdateInterval: intervalToSave } : {}),
    }).catch((err: any) => {
      console.error('添加订阅失败:', err);
      showToast({
        type: 'error',
        title: '添加订阅失败',
        message: err?.message || '请检查链接或网络连接',
      });
    });
  };

  const handleOpenEditModal = (sub: ProfileItem) => {
    setEditingSub(sub);
    setEditName(sub.name);
    setEditUrl(sub.url || '');
    setEditInterval(sub.autoUpdateInterval && sub.autoUpdateInterval > 0 ? sub.autoUpdateInterval : 0);
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSub || isSavingEdit) return;

    const trimmedName = editName.trim();
    if (!trimmedName) {
      showToast({
        type: 'error',
        title: '名称不能为空',
        message: '请输入订阅名称',
      });
      return;
    }
    if (trimmedName.length > 100) {
      showToast({
        type: 'error',
        title: '名称过长',
        message: '订阅名称长度不能超过 100 个字符',
      });
      return;
    }

    const isRemote = editingSub.type === 'remote';
    const trimmedUrl = editUrl.trim();
    if (isRemote && !isValidHttpUrl(trimmedUrl)) {
      showToast({
        type: 'error',
        title: '订阅地址无效',
        message: '远程订阅仅支持合法的 http:// 或 https:// 地址',
      });
      return;
    }

    const urlChanged = isRemote && trimmedUrl !== (editingSub.url || '').trim();
    const targetSubId = editingSub.id;

    setIsSavingEdit(true);
    try {
      await editSubscription({
        id: targetSubId,
        name: trimmedName,
        ...(isRemote
          ? {
              url: trimmedUrl,
              autoUpdateInterval: editInterval,
            }
          : {}),
      });

      setEditingSub(null);
      showToast({
        type: 'success',
        title: '订阅已更新',
        message: '订阅设置已保存并生效',
      });

      if (urlChanged) {
        const shouldRefresh = await confirmDialog({
          title: '订阅地址已更新',
          message: `订阅「${trimmedName}」的地址已修改，是否立即从新地址拉取节点？`,
          confirmText: '立即刷新',
          cancelText: '稍后刷新',
        });
        if (shouldRefresh) {
          void updateSubscription(targetSubId);
        }
      }
    } catch (err: any) {
      showToast({
        type: 'error',
        title: '保存订阅失败',
        message: err?.message || '请检查订阅参数后重试',
      });
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleCopyUrl = (url?: string) => {
    if (!url) return;
    navigator.clipboard.writeText(url);
    showToast({
      type: 'success',
      title: '已复制',
      message: '订阅链接已复制到剪贴板！',
    });
  };

  return (
    <div className="flex flex-col gap-4 max-w-7xl mx-auto animate-in fade-in duration-200 select-none pb-8">
      {/* 头部标题与操作 */}
      <div className="flex items-center justify-between pt-1 pb-1">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-slate-800 dark:text-slate-100 flex items-center gap-2.5">
              <span>订阅管理</span>
            </h1>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 font-semibold tabular-nums">
              共 {subscriptions.length} 个配置源
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            管理远程 HTTP 订阅与本地配置文件，支持多源增量去重与定时自动拉取更新
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <Button
            variant="secondary"
            size="md"
            onClick={() => updateAllSubscriptions()}
            loading={isUpdatingAll}
            icon={<RefreshCw className="w-3.5 h-3.5" />}
          >
            更新所有订阅
          </Button>

          <Button
            variant="primary"
            size="md"
            onClick={() => setIsAddModalOpen(true)}
            icon={<Plus className="w-3.5 h-3.5" />}
          >
            添加订阅源
          </Button>
        </div>
      </div>

      {/* 订阅卡片网格列表 */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {subscriptions.length === 0 ? (
          <div className="col-span-1 md:col-span-2 py-20 flex flex-col items-center justify-center border border-dashed border-slate-300/80 dark:border-white/10 rounded-[22px] text-center bg-white/50 dark:bg-white/[0.01]">
            <Layers className="w-12 h-12 text-slate-300 mb-3" />
            <h3 className="text-sm font-bold text-slate-700 dark:text-slate-200">暂无任何订阅源</h3>
            <p className="text-xs text-slate-400 mt-1 max-w-sm leading-relaxed">
              点击下方按钮输入服务商订阅 URL，或直接在此处一键粘贴节点链接与订阅密文。
            </p>
            <Button
              variant="primary"
              size="md"
              className="mt-4"
              onClick={() => setIsAddModalOpen(true)}
              icon={<Plus className="w-4 h-4" />}
            >
              添加第一个订阅源
            </Button>
          </div>
        ) : (
          subscriptions.map((sub) => {
            const isError = sub.status === 'error';
            const isUpdating = sub.status === 'updating';
            const isActive = sub.id === activeSubscriptionId || sub.active;
            const isEnabled = sub.enabled !== false;

            return (
              <Card
                key={sub.id}
                className={`flex flex-col justify-between p-4 transition-all duration-200 bg-white dark:bg-[#181c26] overflow-hidden ${
                  !isEnabled
                    ? 'opacity-60 grayscale-[35%]'
                    : isError
                    ? 'border-rose-300 dark:border-rose-500/30'
                    : isActive
                    ? 'border-2 border-blue-500 shadow-[0_4px_20px_rgba(37,99,235,0.12)]'
                    : 'hover:shadow-[0_6px_22px_rgba(0,0,0,0.06)]'
                }`}
              >
                {/* 卡片头部 */}
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div
                        className={`w-11 h-11 shrink-0 rounded-2xl flex items-center justify-center font-bold text-xs ${
                          !isEnabled
                            ? 'bg-slate-100 text-slate-400'
                            : isError
                            ? 'bg-rose-50 text-rose-500'
                            : isActive
                            ? 'bg-blue-600 text-white shadow-md shadow-blue-500/25'
                            : 'bg-blue-50 text-blue-600 dark:bg-blue-500/10 dark:text-blue-400'
                        }`}
                      >
                        {sub.type === 'remote' ? (
                          <ExternalLink className="w-5 h-5" />
                        ) : (
                          <Layers className="w-5 h-5" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2 min-w-0">
                          <span className="truncate" title={sub.name}>
                            {sub.name}
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-[11px] px-2 py-0.5 rounded-md font-semibold bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-slate-300">
                            {sub.type === 'remote' ? '远程订阅' : '本地文件'}
                          </span>
                        </h3>
                        <div
                          className="text-xs text-slate-400 font-mono mt-0.5 truncate max-w-full"
                          title={sub.url || sub.filePath}
                        >
                          {sub.url || sub.filePath}
                        </div>
                      </div>
                    </div>

                    {/* 状态与活动徽章 */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isActive && isEnabled && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-white bg-blue-600 px-2.5 py-0.5 rounded-full shadow-sm shrink-0 whitespace-nowrap">
                          <Check className="w-3 h-3 stroke-[3]" />
                          活动中
                        </span>
                      )}

                      {!isEnabled ? (
                        <span className="inline-flex items-center text-[11px] font-medium text-slate-400 bg-slate-100 dark:bg-white/5 px-2.5 py-0.5 rounded-full shrink-0 whitespace-nowrap">
                          已停用
                        </span>
                      ) : isError ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-600 bg-rose-50 dark:bg-rose-500/10 px-2.5 py-0.5 rounded-full border border-rose-200/60 shrink-0 whitespace-nowrap">
                          <AlertTriangle className="w-3 h-3" />
                          更新失败
                        </span>
                      ) : isUpdating ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600 bg-blue-50 dark:bg-blue-500/10 px-2.5 py-0.5 rounded-full shrink-0 whitespace-nowrap">
                          <RefreshCw className="w-3 h-3 animate-spin" />
                          拉取中...
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-600 bg-emerald-50 dark:bg-emerald-500/10 px-2.5 py-0.5 rounded-full border border-emerald-200/60 shrink-0 whitespace-nowrap">
                          <CheckCircle2 className="w-3 h-3" />
                          正常
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 错误详情展示 */}
                  {isError && sub.errorMessage && (
                    <div className="mt-3 p-3 rounded-2xl bg-rose-50 text-xs text-rose-600 font-mono">
                      失败原因: {sub.errorMessage}
                    </div>
                  )}

                  {/* 订阅综合指标与套餐信息 (纵向紧凑列表) */}
                  <div className="mt-4 p-3.5 rounded-2xl bg-slate-50 dark:bg-white/[0.02] border border-slate-100 dark:border-white/5 text-xs flex flex-col divide-y divide-slate-200/50 dark:divide-white/5">
                    {/* 有效节点数 */}
                    <div className="flex items-center justify-between pb-2">
                      <span className="text-slate-400 font-sans flex items-center gap-1.5">
                        <Server className="w-3.5 h-3.5 text-blue-500" />
                        有效节点数
                      </span>
                      <span className="font-bold text-slate-800 dark:text-slate-200 tabular-nums">
                        {sub.nodeCount} 个
                      </span>
                    </div>

                    {/* 服务商订阅流量 */}
                    <div className="py-2 flex flex-col gap-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400 font-sans">服务商订阅流量</span>
                        <span className="font-bold text-slate-800 dark:text-slate-200 tabular-nums">
                          {sub.userInfo &&
                          (sub.userInfo.total || sub.userInfo.download || sub.userInfo.upload) ? (
                            `${(
                              ((sub.userInfo.upload || 0) + (sub.userInfo.download || 0)) /
                              1073741824
                            ).toFixed(1)} GB / ${((sub.userInfo.total || 0) / 1073741824).toFixed(1)} GB`
                          ) : (
                            <span className="text-slate-400 font-normal">未知 (服务商未提供)</span>
                          )}
                        </span>
                      </div>

                      {sub.userInfo && sub.userInfo.total ? (
                        <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-white/10 overflow-hidden">
                          <div
                            className="h-full bg-blue-600 rounded-full transition-all"
                            style={{
                              width: `${Math.min(
                                100,
                                Math.round(
                                  (((sub.userInfo.upload || 0) + (sub.userInfo.download || 0)) /
                                    sub.userInfo.total) *
                                    100
                                )
                              )}%`,
                            }}
                          />
                        </div>
                      ) : null}
                    </div>

                    {/* 套餐到期时间 */}
                    <div className="flex items-center justify-between py-2">
                      <span className="text-slate-400 font-sans">套餐到期时间</span>
                      <span className="font-mono text-slate-700 dark:text-slate-300 font-medium">
                        {sub.userInfo?.expireDate ? (
                          sub.userInfo.expireDate
                        ) : (
                          <span className="text-slate-400">未知</span>
                        )}
                      </span>
                    </div>

                    {/* 最后更新时间 */}
                    <div className="flex items-center justify-between py-2">
                      <span className="text-slate-400 font-sans flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-slate-400" />
                        最后更新时间
                      </span>
                      <span className="text-slate-700 dark:text-slate-300 tabular-nums font-mono">
                        {sub.updatedAt}
                      </span>
                    </div>

                    {/* 自动更新策略（仅远程订阅展示） */}
                    {sub.type === 'remote' && (
                      <div className="flex items-center justify-between py-2">
                        <span className="text-slate-400 font-sans flex items-center gap-1.5">
                          <RefreshCw className="w-3.5 h-3.5 text-slate-400" />
                          自动更新策略
                        </span>
                        <span className="text-slate-700 dark:text-slate-300">
                          {formatAutoUpdateInterval(sub.autoUpdateInterval)}
                        </span>
                      </div>
                    )}

                    {/* 订阅启用开关 */}
                    <div
                      className="flex items-center justify-between pt-2 select-none"
                      title={isEnabled ? '点击停用此订阅源 (从出站节点池移除)' : '点击启用此订阅源'}
                    >
                      <span className="text-slate-400 font-sans">订阅状态</span>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-600 dark:text-slate-300 font-medium whitespace-nowrap">
                          {isEnabled ? '已启用' : '已停用'}
                        </span>
                        <Switch
                          checked={isEnabled}
                          onChange={() => toggleSubscriptionEnabled(sub.id)}
                          size="sm"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* 卡片底部操作按钮 */}
                <div className="mt-4 pt-3 border-t border-slate-100 dark:border-white/5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 shrink-0">
                    {(!isActive || !isEnabled) && !isError && (
                      <Button
                        variant={isEnabled ? 'primary' : 'outline'}
                        size="sm"
                        onClick={() => {
                          if (!isEnabled) {
                            toggleSubscriptionEnabled(sub.id);
                          }
                          setActiveSubscription(sub.id);
                        }}
                        className="h-[30px] px-2.5 text-xs rounded-xl"
                      >
                        {isEnabled ? '设为当前' : '启用并切换'}
                      </Button>
                    )}
                    {isActive && isEnabled && (
                      <span className="h-[30px] px-2.5 text-xs font-bold text-emerald-600 dark:text-emerald-400 inline-flex items-center justify-center rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-500/30 dark:border-emerald-500/40 shrink-0 whitespace-nowrap shadow-sm select-none">
                        正在使用
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0 ml-auto">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleCopyUrl(sub.url || sub.filePath)}
                      icon={<Copy className="w-3.5 h-3.5" />}
                      title="复制订阅 URL"
                      className="h-[30px] px-2 text-xs rounded-xl"
                    >
                      复制
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleOpenEditModal(sub)}
                      icon={<Edit3 className="w-3.5 h-3.5" />}
                      title="编辑订阅名称、地址与自动更新周期"
                      className="h-[30px] px-2 text-xs rounded-xl"
                    >
                      编辑
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => updateSubscription(sub.id)}
                      loading={isUpdating}
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      className="h-[30px] px-2 text-xs rounded-xl"
                    >
                      刷新
                    </Button>

                    <Button
                      variant="danger"
                      size="sm"
                      onClick={async () => {
                        const ok = await confirmDialog({
                          title: '移除订阅',
                          message: `确定要移除订阅 "${sub.name}" 吗？`,
                          confirmText: '移除',
                          danger: true,
                        });
                        if (ok) {
                          await deleteSubscription(sub.id);
                        }
                      }}
                      icon={<Trash2 className="w-3.5 h-3.5" />}
                      className="h-[30px] px-2 text-xs rounded-xl"
                    >
                      删除
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })
        )}
      </div>

      {/* 添加新订阅 / 万能节点导入模态弹窗 */}
      <Modal
        isOpen={isAddModalOpen}
        onClose={() => {
          if (previewTimerRef.current) {
            clearTimeout(previewTimerRef.current);
            previewTimerRef.current = null;
          }
          previewReqIdRef.current++;
          setIsAddModalOpen(false);
          setNewSubInterval(DEFAULT_AUTO_UPDATE_MINUTES);
          setDetectedSummary(null);
        }}
        title="添加订阅源或直接导入节点"
        footer={
          <>
            <Button
              variant="outline"
              size="md"
              onClick={() => {
                if (previewTimerRef.current) {
                  clearTimeout(previewTimerRef.current);
                  previewTimerRef.current = null;
                }
                previewReqIdRef.current++;
                setIsAddModalOpen(false);
                setNewSubInterval(DEFAULT_AUTO_UPDATE_MINUTES);
                setDetectedSummary(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              onClick={handleAddSubmit}
              disabled={!newSubUrl.trim()}
            >
              确认添加与导入
            </Button>
          </>
        }
      >
        <form onSubmit={handleAddSubmit} className="flex flex-col gap-4 text-xs">
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs">
                订阅链接 / 节点分享链接 / Base64 / 配置文件
              </label>
              <button
                type="button"
                onClick={handlePasteFromClipboard}
                className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700 font-semibold"
              >
                <Clipboard className="w-3.5 h-3.5" />
                读取剪贴板
              </button>
            </div>
            <textarea
              rows={4}
              placeholder="直接粘贴任意内容：远程订阅 URL (http/https)、单个或多行节点链接 (vless://、vmess://、ss://、ssr://、trojan://、hy2://、hysteria://、tuic://、anytls://、wg://、socks5:// 等)、Base64 订阅密文、Clash YAML 或本地文件路径..."
              value={newSubUrl}
              onChange={(e) => handleUrlChange(e.target.value)}
              className="w-full px-4 py-3 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 font-mono text-xs leading-relaxed resize-none"
              required
            />

            {/* 实时智能识别状态指示 */}
            {detectedSummary && (
              <div className="mt-2.5 flex items-center gap-2 animate-in fade-in duration-150">
                {detectedSummary.type === 'nodes' && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 text-xs font-semibold">
                    <Sparkles className="w-4 h-4 text-emerald-500" />
                    <span>
                      已智能识别出 <strong>{detectedSummary.count}</strong> 个有效代理节点 (协议: {detectedSummary.protocolText})
                    </span>
                  </div>
                )}
                {detectedSummary.type === 'remote' && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-50 dark:bg-blue-500/10 text-blue-600 text-xs font-semibold">
                    <ExternalLink className="w-4 h-4 text-blue-500" />
                    <span>已智能识别为远程 HTTP/HTTPS 订阅链接</span>
                  </div>
                )}
                {detectedSummary.type === 'file' && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-50 dark:bg-blue-500/10 text-blue-600 text-xs font-semibold">
                    <Server className="w-4 h-4 text-blue-500" />
                    <span>已智能识别为本地配置文件路径</span>
                  </div>
                )}
                {detectedSummary.type === 'unknown' && newSubUrl.trim() && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 text-amber-600 text-xs font-semibold">
                    <AlertTriangle className="w-4 h-4 text-amber-500" />
                    <span>万能解析引擎待命：输入即可自动解包识别</span>
                  </div>
                )}
              </div>
            )}
            <p className="text-[11px] text-slate-400 mt-2">
              万能输入栏：无论任何链接格式直接输入，系统均能全自动识别、去重并同步入库。
            </p>
          </div>

          <div>
            <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs mb-1.5">
              订阅显示名称 (可选，留空将自动智能命名)
            </label>
            <input
              type="text"
              maxLength={100}
              placeholder={detectedSummary?.suggestion || '例如：专线 VIP 订阅'}
              value={newSubName}
              onChange={(e) => setNewSubName(e.target.value)}
              className="w-full px-4 py-2.5 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            />
          </div>

          {detectedSummary?.type !== 'nodes' && detectedSummary?.type !== 'file' && (
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs mb-1.5">
                自动更新周期
              </label>
              <select
                value={newSubInterval}
                onChange={(e) => setNewSubInterval(Number(e.target.value))}
                className="w-full px-4 py-2.5 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/30 cursor-pointer"
              >
                {AUTO_UPDATE_OPTIONS.map((opt) => (
                  <option key={opt.minutes} value={opt.minutes} className="bg-white dark:bg-[#181c26]">
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </form>
      </Modal>

      {/* 编辑订阅弹窗 */}
      <Modal
        isOpen={Boolean(editingSub)}
        onClose={() => {
          if (!isSavingEdit) setEditingSub(null);
        }}
        title="编辑订阅源"
        footer={
          <>
            <Button
              variant="outline"
              size="md"
              disabled={isSavingEdit}
              onClick={() => setEditingSub(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={isSavingEdit}
              onClick={handleEditSubmit}
            >
              保存修改
            </Button>
          </>
        }
      >
        {editingSub && (
          <form onSubmit={handleEditSubmit} className="flex flex-col gap-4 text-xs">
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs mb-1.5">
                订阅名称
              </label>
              <input
                type="text"
                maxLength={100}
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="请输入订阅显示名称"
                className="w-full px-4 py-2.5 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                required
              />
            </div>

            {editingSub.type === 'remote' ? (
              <>
                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs mb-1.5">
                    订阅地址 (仅支持 http / https)
                  </label>
                  <input
                    type="url"
                    value={editUrl}
                    onChange={(e) => setEditUrl(e.target.value)}
                    placeholder="https://example.com/sub"
                    className="w-full px-4 py-2.5 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 font-mono text-xs"
                    required
                  />
                </div>

                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs mb-1.5">
                    自动更新周期
                  </label>
                  <select
                    value={editInterval}
                    onChange={(e) => setEditInterval(Number(e.target.value))}
                    className="w-full px-4 py-2.5 rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/30 cursor-pointer"
                  >
                    {AUTO_UPDATE_OPTIONS.map((opt) => (
                      <option key={opt.minutes} value={opt.minutes} className="bg-white dark:bg-[#181c26]">
                        {opt.label}
                      </option>
                    ))}
                    {editInterval > 0 && !AUTO_UPDATE_OPTIONS.some((opt) => opt.minutes === editInterval) && (
                      <option value={editInterval} className="bg-white dark:bg-[#181c26]">
                        当前自定义 ({editInterval} 分钟)
                      </option>
                    )}
                  </select>
                </div>
              </>
            ) : (
              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-bold text-xs mb-1.5">
                  本地来源
                </label>
                <div className="px-4 py-2.5 rounded-2xl bg-slate-100/80 dark:bg-white/[0.03] border border-slate-200/60 dark:border-white/10 text-slate-500 dark:text-slate-400 font-mono text-xs break-all">
                  {editingSub.filePath || '本地导入节点内容'}
                </div>
              </div>
            )}
          </form>
        )}
      </Modal>
    </div>
  );
};
