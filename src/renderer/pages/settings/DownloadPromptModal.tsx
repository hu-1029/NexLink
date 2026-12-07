import React from 'react';
import { ArrowUpCircle, Download, ExternalLink } from 'lucide-react';
import { Modal } from '../../components/common/Modal';
import { Button } from '../../components/common/Button';
import type { UpdateInfo } from '../../../shared/types';

interface DownloadPromptModalProps {
  isOpen: boolean;
  onClose: () => void;
  pendingUpdateInfo: UpdateInfo | null;
  updateResult: UpdateInfo | null;
  appVersion?: string;
  onStartDownload: (url: string) => void;
  onOpenUrl: (url: string) => void;
}

/**
 * 发现新版本确认下载弹窗
 */
export const DownloadPromptModal: React.FC<DownloadPromptModalProps> = ({
  isOpen,
  onClose,
  pendingUpdateInfo,
  updateResult,
  appVersion,
  onStartDownload,
  onOpenUrl,
}) => {
  const promptDownloadUrl = pendingUpdateInfo?.downloadUrl || updateResult?.downloadUrl;
  const promptReleaseUrl =
    pendingUpdateInfo?.htmlUrl ||
    updateResult?.htmlUrl ||
    'https://github.com/hu-1029/NexLink/releases';
  const curVer = pendingUpdateInfo?.currentVersion || updateResult?.currentVersion || appVersion;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="发现新版本"
      maxWidth="md"
      footer={
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={onClose}
            className="text-xs px-3 py-1.5 cursor-pointer"
          >
            稍后下载
          </Button>
          {promptDownloadUrl ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                onClose();
                onStartDownload(promptDownloadUrl);
              }}
              className="text-xs px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              立即下载
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                onClose();
                onOpenUrl(promptReleaseUrl);
              }}
              className="text-xs px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              前往 Release 页面
            </Button>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-3 py-1">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-blue-500/10 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
            <ArrowUpCircle className="w-6 h-6" />
          </div>
          <div>
            <h4 className="text-sm font-bold text-slate-900 dark:text-white">
              检测到 NexLink 新版本: v{pendingUpdateInfo?.latestVersion || updateResult?.latestVersion}
            </h4>
            <p className="text-xs text-slate-400 mt-0.5">
              {`当前运行版本为 ${curVer ? `v${curVer}` : '当前版本'}。`}
              {promptDownloadUrl
                ? '是否立即开始下载新版本安装包？'
                : '暂未找到适配当前形态的自动更新包，请前往 Release 页面手动查看。'}
            </p>
          </div>
        </div>

        {(pendingUpdateInfo?.releaseNotes || updateResult?.releaseNotes) && (
          <div className="p-3 rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-xs text-slate-600 dark:text-slate-300 max-h-36 overflow-y-auto leading-relaxed whitespace-pre-wrap font-sans">
            <span className="font-bold text-slate-700 dark:text-slate-200 block mb-1">
              本次更新说明：
            </span>
            {pendingUpdateInfo?.releaseNotes || updateResult?.releaseNotes}
          </div>
        )}
      </div>
    </Modal>
  );
};
