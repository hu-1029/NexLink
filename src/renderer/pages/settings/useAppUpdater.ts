import { useCallback, useEffect, useState } from 'react';
import type { AppSettings, UpdateDownloadProgress, UpdateInfo } from '../../../shared/types';

interface UseAppUpdaterOptions {
  settings?: AppSettings;
  downloadedUpdate?: UpdateDownloadProgress | null;
  onPersistPatch: (patch: Partial<AppSettings>) => void;
}

/**
 * 封装设置页应用更新检查、进度监听、下载与安装状态管理
 */
export function useAppUpdater({
  settings,
  downloadedUpdate,
  onPersistPatch,
}: UseAppUpdaterOptions) {
  const [autoUpdate, setAutoUpdate] = useState(
    settings?.autoUpdate !== false && settings?.autoCheckUpdate !== false
  );
  const [lastCheckUpdateAt, setLastCheckUpdateAt] = useState(settings?.lastCheckUpdateAt || 0);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateInfo | null>(
    downloadedUpdate?.updateInfo || null
  );
  const [downloadProgress, setDownloadProgress] = useState<UpdateDownloadProgress | null>(
    downloadedUpdate || null
  );
  const [isDownloading, setIsDownloading] = useState(
    Boolean(downloadedUpdate?.status === 'downloading')
  );
  const [isDownloaded, setIsDownloaded] = useState(
    Boolean(downloadedUpdate?.status === 'downloaded')
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [isDownloadPromptOpen, setIsDownloadPromptOpen] = useState(false);
  const [pendingUpdateInfo, setPendingUpdateInfo] = useState<UpdateInfo | null>(null);

  useEffect(() => {
    if (!settings) return;
    if (typeof settings.autoUpdate === 'boolean') {
      setAutoUpdate(settings.autoUpdate);
    } else if (typeof settings.autoCheckUpdate === 'boolean') {
      setAutoUpdate(settings.autoCheckUpdate);
    }
    if (settings.lastCheckUpdateAt) {
      setLastCheckUpdateAt(settings.lastCheckUpdateAt);
    }
  }, [settings]);

  const applyUpdateProgressState = useCallback(
    (status: UpdateDownloadProgress | null | undefined) => {
      if (!status) return;
      setDownloadProgress(status);
      if (status.status === 'downloaded') {
        setIsDownloaded(true);
        setIsDownloading(false);
        setUpdateError(null);
        if (status.updateInfo) {
          setUpdateResult(status.updateInfo);
        }
      } else if (status.status === 'downloading') {
        setIsDownloading(true);
        setUpdateError(null);
        if (status.updateInfo) {
          setUpdateResult(status.updateInfo);
        }
      } else if (status.status === 'available') {
        setIsDownloading(false);
        setUpdateError(null);
        if (status.updateInfo) {
          setUpdateResult(status.updateInfo);
        }
      } else if (status.status === 'not-available') {
        setIsDownloading(false);
        setIsDownloaded(false);
        setUpdateError(null);
        if (status.updateInfo) {
          setUpdateResult(status.updateInfo);
        }
      } else if (status.status === 'error') {
        setIsDownloading(false);
        setUpdateError(status.error || '下载更新包失败');
      }
    },
    []
  );

  useEffect(() => {
    applyUpdateProgressState(downloadedUpdate);
  }, [downloadedUpdate, applyUpdateProgressState]);

  useEffect(() => {
    let active = true;
    window.nexlinkAPI?.updater
      ?.getState?.()
      .then((state) => {
        if (active && state) {
          applyUpdateProgressState(state);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [applyUpdateProgressState]);

  useEffect(() => {
    if (!window.nexlinkAPI?.updater?.onUpdateStatus) return;
    const unsub = window.nexlinkAPI.updater.onUpdateStatus((status) => {
      applyUpdateProgressState(status);
      if (
        status.status === 'downloaded' ||
        status.status === 'error' ||
        status.status === 'available'
      ) {
        setLastCheckUpdateAt(Date.now());
      }
    });
    return () => unsub?.();
  }, [applyUpdateProgressState]);

  const handleStartDownload = useCallback(
    async (customUrl?: string) => {
      const url = customUrl || pendingUpdateInfo?.downloadUrl || updateResult?.downloadUrl;
      if (!window.nexlinkAPI?.updater || !url) return;
      setIsDownloading(true);
      setIsDownloaded(false);
      setUpdateError(null);
      try {
        const res = await window.nexlinkAPI.updater.downloadUpdate(url);
        if (!res.success) {
          setUpdateError(res.error || '下载失败');
          setIsDownloading(false);
        } else if (res.filePath) {
          setIsDownloaded(true);
          setIsDownloading(false);
        }
      } catch (err: any) {
        setUpdateError(err.message || '下载更新包异常');
        setIsDownloading(false);
      }
    },
    [pendingUpdateInfo?.downloadUrl, updateResult?.downloadUrl]
  );

  const handleCheckUpdate = useCallback(
    async (isManual = true) => {
      void isManual;
      if (!window.nexlinkAPI?.updater) return;
      setIsCheckingUpdate(true);
      setUpdateError(null);
      try {
        const res = await window.nexlinkAPI.updater.checkUpdate();
        setUpdateResult(res);
        const now = Date.now();
        setLastCheckUpdateAt(now);
        onPersistPatch({ lastCheckUpdateAt: now });
        if (res.error) {
          setUpdateError(res.error);
        } else if (res.hasUpdate) {
          const latestState = await window.nexlinkAPI.updater.getState?.().catch(() => null);
          if (
            latestState?.status === 'downloaded' &&
            latestState.updateInfo?.latestVersion === res.latestVersion
          ) {
            applyUpdateProgressState(latestState);
            return;
          }
          setPendingUpdateInfo(res);
          if (!res.downloadUrl) {
            setUpdateError(
              `发现新版本 v${res.latestVersion}，暂未找到适配当前形态的更新包，请前往发布页查看`
            );
            setIsDownloadPromptOpen(true);
          } else if (!autoUpdate) {
            setIsDownloadPromptOpen(true);
          } else {
            void handleStartDownload(res.downloadUrl);
          }
        } else {
          setIsDownloaded(false);
        }
      } catch (err: any) {
        setUpdateError(err.message || '检查更新失败');
      } finally {
        setIsCheckingUpdate(false);
      }
    },
    [applyUpdateProgressState, autoUpdate, handleStartDownload, onPersistPatch]
  );

  const handleCancelDownload = useCallback(async () => {
    if (!window.nexlinkAPI?.updater) return;
    await window.nexlinkAPI.updater.cancelDownload();
    setIsDownloading(false);
  }, []);

  const handleInstallUpdate = useCallback(async () => {
    if (!window.nexlinkAPI?.updater) return;
    try {
      const res = await window.nexlinkAPI.updater.installUpdate();
      if (res && !res.success) {
        setUpdateError(res.error || '启动安装程序失败');
      }
    } catch (err: any) {
      setUpdateError(err.message || '启动安装程序异常');
    }
  }, []);

  const handleOpenUrl = useCallback((url: string) => {
    if (!/^https?:\/\//i.test(url)) return;
    if (window.nexlinkAPI?.updater?.openUrl) {
      window.nexlinkAPI.updater.openUrl(url).catch(console.error);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }, []);

  return {
    autoUpdate,
    setAutoUpdate,
    lastCheckUpdateAt,
    isCheckingUpdate,
    updateResult,
    downloadProgress,
    isDownloading,
    isDownloaded,
    updateError,
    isDownloadPromptOpen,
    setIsDownloadPromptOpen,
    pendingUpdateInfo,
    handleCheckUpdate,
    handleStartDownload,
    handleCancelDownload,
    handleInstallUpdate,
    handleOpenUrl,
  };
}
