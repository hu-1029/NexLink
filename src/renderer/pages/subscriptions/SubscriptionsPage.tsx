import React, { useState } from 'react';
import { AddSubscriptionModal } from './AddSubscriptionModal';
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
  Copy,
  Edit3,
  ExternalLink,
  Layers,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from 'lucide-react';
import type { ProfileItem } from '../../../shared/types';

const AUTO_UPDATE_OPTIONS: Array<{ label: string; minutes: number }> = [
  { label: '关闭', minutes: 0 },
  { label: '30 分钟', minutes: 30 },
  { label: '1 小时', minutes: 60 },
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

export const SubscriptionsPage: React.FC = () => {
  const {
    subscriptions,
    activeSubscriptionId,
    setActiveSubscription,
    toggleSubscriptionEnabled,
    updateSubscription,
    updateAllSubscriptions,
    editSubscription,
    deleteSubscription,
    isUpdatingAll,
  } = useProfileStore();

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);

  // 编辑订阅弹窗状态
  const [editingSub, setEditingSub] = useState<ProfileItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editInterval, setEditInterval] = useState<number>(0);
  const [isSavingEdit, setIsSavingEdit] = useState(false);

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
                            {sub.ipImport?.mode === 'template' ? '优选 IP' : sub.ipImport ? 'IP + 端口' : sub.type === 'remote' ? '远程订阅' : '本地文件'}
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
                        {!!sub.skippedEndpoints && <span className="ml-2 text-amber-600 font-normal">未识别 {sub.skippedEndpoints} 个</span>}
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

      {isAddModalOpen && (
        <AddSubscriptionModal intervals={AUTO_UPDATE_OPTIONS} onClose={() => setIsAddModalOpen(false)} />
      )}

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
