import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Server, Trash2 } from 'lucide-react';
import { Card } from '../../components/common/Card';
import type { CoreLifecycleState } from '../../../shared/types';
import type { CoreStatusUiMeta } from '../../../shared/core-status';
import type { CoreStatusStyleTokens } from '../../utils/coreStatusStyle';

/**
 * 核心运行时长独立计时显示（每秒 tick 仅重绘自身，不触发 DashboardPage 整页重渲染）
 */
export const CoreUptimeValue: React.FC<{ coreRunning: boolean; uptime?: number }> = React.memo(
  ({ coreRunning, uptime }) => {
    const [uptimeStr, setUptimeStr] = useState<string>('00:00:00');
    const startTimeRef = useRef<number | null>(null);

    useEffect(() => {
      let timer: ReturnType<typeof setInterval> | null = null;
      if (coreRunning) {
        const serverUptimeMs = uptime ? uptime * 1000 : 0;
        if (!startTimeRef.current || serverUptimeMs > 0) {
          startTimeRef.current = Date.now() - serverUptimeMs;
        }
        const updateUptime = () => {
          if (!startTimeRef.current) return;
          const elapsedSec = Math.max(0, Math.floor((Date.now() - startTimeRef.current) / 1000));
          const h = String(Math.floor(elapsedSec / 3600)).padStart(2, '0');
          const m = String(Math.floor((elapsedSec % 3600) / 60)).padStart(2, '0');
          const s = String(elapsedSec % 60).padStart(2, '0');
          setUptimeStr(`${h}:${m}:${s}`);
        };
        updateUptime();
        timer = setInterval(updateUptime, 1000);
      } else {
        startTimeRef.current = null;
        setUptimeStr('00:00:00');
      }
      return () => {
        if (timer) clearInterval(timer);
      };
    }, [coreRunning, uptime]);

    return (
      <span className="text-lg font-bold text-slate-900 dark:text-white mt-1 tabular-nums tracking-tight">
        {uptimeStr}
      </span>
    );
  }
);

CoreUptimeValue.displayName = 'CoreUptimeValue';

/**
 * 内存信息卡片（每 5 秒轮询一次，核心未运行时仅拉取一次应用快照且不启动周期轮询）
 */
export const MemoryMetricsCard: React.FC<{ coreRunning: boolean }> = React.memo(({ coreRunning }) => {
  const [memoryStats, setMemoryStats] = useState<{
    appMB: number;
    coreMB: number;
    totalMB: number;
    appPercent: number;
    corePercent: number;
  }>({
    appMB: 0,
    coreMB: 0,
    totalMB: 0,
    appPercent: 50,
    corePercent: 50,
  });

  useEffect(() => {
    let cancelled = false;

    const fetchMemory = async () => {
      if ((window.nexlinkAPI?.system as any)?.getMemory) {
        try {
          const res = await (window.nexlinkAPI.system as any).getMemory();
          if (cancelled || !res) return;
          const aMB = Number((res.appBytes / (1024 * 1024)).toFixed(1));
          const cMB = Number((res.coreBytes / (1024 * 1024)).toFixed(1));
          const tMB = Number((res.totalBytes / (1024 * 1024)).toFixed(1));
          const total = aMB + cMB || 1;
          const aPercent = Math.max(5, Math.min(95, Math.round((aMB / total) * 100)));
          const cPercent = 100 - aPercent;
          setMemoryStats({
            appMB: aMB,
            coreMB: cMB,
            totalMB: tMB,
            appPercent: aPercent,
            corePercent: cPercent,
          });
        } catch {
          // ignore
        }
      }
    };

    void fetchMemory();
    if (!coreRunning) {
      return () => {
        cancelled = true;
      };
    }

    const memTimer = setInterval(() => {
      void fetchMemory();
    }, 5000);
    return () => {
      cancelled = true;
      clearInterval(memTimer);
    };
  }, [coreRunning]);

  return (
    <Card className="col-span-6 md:col-span-3 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26]">
      <div>
        <div className="flex items-center justify-between text-xs">
          <span className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100">
            <Server className="w-4 h-4 text-blue-500" />
            <span>内存信息</span>
          </span>
        </div>

        <div className="text-xl font-bold tracking-tight text-slate-900 dark:text-white mt-1.5 tabular-nums">
          {memoryStats.totalMB > 0 ? memoryStats.totalMB : '--'}{' '}
          <span className="text-xs font-normal text-slate-400">MB</span>
        </div>
      </div>

      <div className="mt-2.5">
        <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-white/5 overflow-hidden flex">
          <div
            className="h-full bg-blue-600 rounded-l-full transition-all duration-500"
            style={{ width: `${memoryStats.appPercent}%` }}
          />
          <div
            className="h-full bg-sky-400 rounded-r-full transition-all duration-500"
            style={{ width: `${memoryStats.corePercent}%` }}
          />
        </div>

        <div className="flex items-center justify-between text-[11px] text-slate-400 mt-2 tabular-nums">
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-600" />
            <span>应用 {memoryStats.appMB} MB</span>
          </span>
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />
            <span>内核 {memoryStats.coreMB} MB</span>
          </span>
        </div>
      </div>
    </Card>
  );
});

MemoryMetricsCard.displayName = 'MemoryMetricsCard';

interface CoreConnectionsContextValue {
  coreRunning: boolean;
  connections: any[];
  activeConnCount: number;
  totalRequestsCount: number;
  totalDnsQueriesCount: number;
  clearConnections: () => Promise<void>;
}

const CoreConnectionsContext = createContext<CoreConnectionsContextValue>({
  coreRunning: false,
  connections: [],
  activeConnCount: 0,
  totalRequestsCount: 0,
  totalDnsQueriesCount: 0,
  clearConnections: async () => {},
});

export function useCoreConnections(): CoreConnectionsContextValue {
  return useContext(CoreConnectionsContext);
}

/**
 * 活跃连接与请求计数上下文提供器（每 3 秒统一轮询 1 次 getConnections，不再触发 getRules）
 */
export const CoreConnectionsProvider: React.FC<{
  coreRunning: boolean;
  children: React.ReactNode;
}> = ({ coreRunning, children }) => {
  const seenConnIdsRef = useRef<Set<string>>(new Set());
  const seenDnsReqIdsRef = useRef<Set<string>>(new Set());
  const [connections, setConnections] = useState<any[]>([]);
  const [activeConnCount, setActiveConnCount] = useState<number>(0);
  const [totalRequestsCount, setTotalRequestsCount] = useState<number>(0);
  const [totalDnsQueriesCount, setTotalDnsQueriesCount] = useState<number>(0);

  useEffect(() => {
    if (!coreRunning) {
      setConnections([]);
      setActiveConnCount(0);
      seenConnIdsRef.current.clear();
      seenDnsReqIdsRef.current.clear();
      setTotalRequestsCount(0);
      setTotalDnsQueriesCount(0);
      return;
    }

    if (!window.nexlinkAPI?.core?.getConnections) return;

    let cancelled = false;
    const fetchConns = () => {
      window.nexlinkAPI.core
        .getConnections()
        .then((res: any) => {
          if (cancelled || !Array.isArray(res?.connections)) return;
          setActiveConnCount(res.connections.length);
          setConnections(res.connections.slice(0, 50));
          res.connections.forEach((c: any) => {
            if (c.id && !seenConnIdsRef.current.has(c.id)) {
              if (seenConnIdsRef.current.size >= 5000) {
                const oldest = seenConnIdsRef.current.values().next().value;
                if (oldest !== undefined) seenConnIdsRef.current.delete(oldest);
              }
              seenConnIdsRef.current.add(c.id);
            }
            if (c.id && c.metadata?.host && !seenDnsReqIdsRef.current.has(c.id)) {
              if (seenDnsReqIdsRef.current.size >= 5000) {
                const oldest = seenDnsReqIdsRef.current.values().next().value;
                if (oldest !== undefined) seenDnsReqIdsRef.current.delete(oldest);
              }
              seenDnsReqIdsRef.current.add(c.id);
            }
          });
          setTotalRequestsCount(seenConnIdsRef.current.size);
          setTotalDnsQueriesCount(seenDnsReqIdsRef.current.size);
        })
        .catch(() => {});
    };

    fetchConns();
    const connTimer = setInterval(fetchConns, 3000);
    return () => {
      cancelled = true;
      clearInterval(connTimer);
    };
  }, [coreRunning]);

  const clearConnections = useCallback(async () => {
    if (window.nexlinkAPI?.core) {
      try {
        await window.nexlinkAPI.core.closeConnection('');
        setConnections([]);
        setActiveConnCount(0);
      } catch {
        // 静默
      }
    }
  }, []);

  const value = useMemo(
    () => ({
      coreRunning,
      connections,
      activeConnCount,
      totalRequestsCount,
      totalDnsQueriesCount,
      clearConnections,
    }),
    [
      coreRunning,
      connections,
      activeConnCount,
      totalRequestsCount,
      totalDnsQueriesCount,
      clearConnections,
    ]
  );

  return <CoreConnectionsContext.Provider value={value}>{children}</CoreConnectionsContext.Provider>;
};

/**
 * 底部三大统计指标卡片（实时连接 / 最近请求 / DNS 查询）
 */
export const CoreMetricsStrip: React.FC = React.memo(() => {
  const { coreRunning, activeConnCount, totalRequestsCount, totalDnsQueriesCount } =
    useCoreConnections();

  return (
    <Card className="col-span-12 md:col-span-6 flex items-center justify-around p-4 bg-white dark:bg-[#181c26]">
      <div className="text-center">
        <div className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
          {coreRunning ? activeConnCount : 0}
        </div>
        <div className="text-xs text-slate-400 mt-1">实时连接</div>
      </div>

      <div className="h-8 w-px bg-slate-100 dark:bg-white/5" />

      <div className="text-center">
        <div className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
          {coreRunning ? totalRequestsCount : 0}
        </div>
        <div className="text-xs text-slate-400 mt-1">最近请求</div>
      </div>

      <div className="h-8 w-px bg-slate-100 dark:bg-white/5" />

      <div className="text-center">
        <div className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
          {coreRunning ? totalDnsQueriesCount : 0}
        </div>
        <div className="text-xs text-slate-400 mt-1">DNS 查询</div>
      </div>
    </Card>
  );
});

CoreMetricsStrip.displayName = 'CoreMetricsStrip';

/**
 * 活跃网络连接列表卡片
 */
export const ActiveConnectionsCard: React.FC<{
  coreState: CoreLifecycleState;
  coreMeta: CoreStatusUiMeta;
  coreStyles: CoreStatusStyleTokens;
}> = React.memo(({ coreState, coreMeta, coreStyles }) => {
  const { coreRunning, connections, activeConnCount } = useCoreConnections();

  return (
    <Card className="col-span-12 md:col-span-6 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26] h-full overflow-hidden">
      <div>
        {/* 头部标题与分流状态 */}
        <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-white/5">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
              <Activity className="w-3.5 h-3.5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100">
                  活跃网络连接
                </h3>
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/5 text-slate-500 tabular-nums">
                  {coreRunning ? activeConnCount : 0} 并发
                </span>
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">{coreMeta.connectionsSubtitle}</div>
            </div>
          </div>

          <span
            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
              coreState === 'stopped'
                ? 'text-slate-400 bg-slate-100 dark:bg-white/5 border-transparent'
                : coreStyles.softBadgeClass
            }`}
          >
            {coreMeta.connectionsBadgeLabel}
          </span>
        </div>

        {/* 精致紧凑表头对齐栏 */}
        <div className="grid grid-cols-12 text-[10px] font-semibold text-slate-400 px-2 pt-2 pb-1 uppercase tracking-wider">
          <div className="col-span-6">目标主机 / 端口</div>
          <div className="col-span-2 text-center">网络协议</div>
          <div className="col-span-2 text-center">命中分流</div>
          <div className="col-span-2 text-right">累计流量</div>
        </div>

        {/* 列表项 (高度自适应做短至 max-h-[136px]，与左侧 6 按钮网格等高饱满) */}
        <div className="flex flex-col gap-1 overflow-y-auto max-h-[136px] text-xs pr-1">
          {connections.length === 0 ? (
            <div className="py-4 text-center text-slate-400 text-[11px] font-sans">
              {coreState === 'running'
                ? '当前暂无外部网络活动连接'
                : coreState === 'starting'
                  ? '核心正在启动，请稍候...'
                  : coreState === 'stopping'
                    ? '核心正在关闭并清理连接...'
                    : '代理核心处于关闭状态，未产生任何连接'}
            </div>
          ) : (
            connections.map((conn, idx) => (
              <div
                key={conn.id || idx}
                className="grid grid-cols-12 items-center px-2 py-1.5 rounded-lg bg-slate-50/70 dark:bg-white/[0.02] hover:bg-blue-50/40 dark:hover:bg-white/[0.05] transition-colors"
              >
                <div className="col-span-6 flex items-center gap-1.5 truncate pr-2">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
                  <span
                    className="font-medium text-slate-800 dark:text-slate-200 truncate text-[11px] tabular-nums"
                    title={conn.metadata?.host || conn.metadata?.destinationIP}
                  >
                    {conn.metadata?.host || conn.metadata?.destinationIP || '未知目标'}:
                    {conn.metadata?.destinationPort}
                  </span>
                </div>

                <div className="col-span-2 text-center">
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-tight">
                    {conn.metadata?.network || 'TCP'}
                  </span>
                </div>

                <div className="col-span-2 text-center truncate">
                  <span className="text-[10px] px-2 py-0.5 rounded font-semibold text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-500/10">
                    {conn.rule || 'Match'}
                  </span>
                </div>

                <div className="col-span-2 text-right font-bold text-slate-800 dark:text-slate-200 text-[11px] tabular-nums">
                  {(conn.download / 1024).toFixed(1)} KB
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 底部缓冲状态条 */}
      <div className="mt-2 pt-1.5 border-t border-slate-100 dark:border-white/5 flex items-center justify-between text-[10px] text-slate-400">
        <span className="flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
          <span>智能流控：活跃监听</span>
        </span>
        <span className="tabular-nums">实时缓冲窗口：64 KB</span>
      </div>
    </Card>
  );
});

ActiveConnectionsCard.displayName = 'ActiveConnectionsCard';

/**
 * 清空当前连接运维磁贴（直连 CoreConnectionsContext，点击后立即清空本地与核心连接）
 */
export const ClearConnectionsTile: React.FC = React.memo(() => {
  const { clearConnections } = useCoreConnections();
  return (
    <button
      onClick={() => {
        void clearConnections();
      }}
      className="group flex items-center gap-3 p-3 rounded-2xl bg-slate-50/80 hover:bg-rose-50/70 dark:bg-white/[0.03] dark:hover:bg-rose-500/10 text-left transition-all border border-slate-100/80 dark:border-white/5 shadow-2xs hover:border-rose-300 dark:hover:border-rose-500/40 active:scale-[0.98] cursor-pointer"
    >
      <div className="w-8 h-8 rounded-xl bg-rose-500/10 dark:bg-rose-500/20 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
        <Trash2 className="w-4 h-4 group-hover:scale-110 transition-transform duration-200" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-bold text-slate-800 dark:text-slate-100 group-hover:text-rose-600 dark:group-hover:text-rose-400 truncate">
          清空当前连接
        </div>
        <div className="text-[10px] text-slate-400 truncate mt-0.5">阻断全部外部并发流</div>
      </div>
    </button>
  );
});

ClearConnectionsTile.displayName = 'ClearConnectionsTile';
