import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, HelpCircle } from 'lucide-react';
import { Card } from '../../components/common/Card';
import { SparklineChart } from '../../components/common/SparklineChart';
import type { TrafficPeriodSummary, TrafficStats } from '../../../shared/types';

function formatTrafficVolume(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safeBytes >= 1024 * 1024 * 1024) {
    return `${(safeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRate(bytesPerSec: number): { num: number; unit: string } {
  if (bytesPerSec >= 1024 * 1024) {
    return { num: Number((bytesPerSec / (1024 * 1024)).toFixed(1)), unit: 'MB/s' };
  }
  if (bytesPerSec >= 1024) {
    return { num: Number((bytesPerSec / 1024).toFixed(1)), unit: 'KB/s' };
  }
  return { num: Math.round(bytesPerSec), unit: 'B/s' };
}

function formatPeakRate(bytesPerSec: number): { num: number; unit: string } {
  const kb = bytesPerSec / 1024;
  if (kb >= 1024) {
    return { num: Number((kb / 1024).toFixed(1)), unit: 'MB/s' };
  }
  return { num: Math.round(kb), unit: 'KB/s' };
}

const EMPTY_TRAFFIC_SUMMARY: TrafficPeriodSummary = {
  todayUp: 0,
  todayDown: 0,
  sevenDayUp: 0,
  sevenDayDown: 0,
  thirtyDayUp: 0,
  thirtyDayDown: 0,
  totalUp: 0,
  totalDown: 0,
};

interface TrafficStatCardProps {
  direction: 'up' | 'down';
  speed: number;
  speedUnit: string;
  peak: number;
  peakUnit: string;
  todayBytes: number;
  sevenDayBytes: number;
  thirtyDayBytes: number;
  totalBytes: number;
  history: number[];
  tooltipAlign: 'left' | 'right';
}

const TrafficStatCard: React.FC<TrafficStatCardProps> = React.memo(
  ({
    direction,
    speed,
    speedUnit,
    peak,
    peakUnit,
    todayBytes,
    sevenDayBytes,
    thirtyDayBytes,
    totalBytes,
    history,
    tooltipAlign,
  }) => {
    const isUp = direction === 'up';
    const Icon = isUp ? ArrowUp : ArrowDown;
    const label = isUp ? '上传' : '下载';
    const statsRows = [
      { key: '今日流量', value: todayBytes },
      { key: '近 7 日', value: sevenDayBytes },
      { key: '近 30 日', value: thirtyDayBytes },
      { key: '历史累计', value: totalBytes },
    ];

    return (
      <Card className="col-span-6 md:col-span-3 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26] relative overflow-visible hover:z-30">
        <div>
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300">
              <Icon className="w-3.5 h-3.5 text-blue-500" />
              <span>{label}</span>
            </span>
            <span className="text-slate-400 text-[11px] tabular-nums">
              峰值 {peak} {peakUnit}
            </span>
          </div>

          <div className="mt-2.5 flex items-baseline">
            <span className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
              {speed}
            </span>
            <span className="text-xs font-semibold text-slate-400 ml-1">{speedUnit}</span>
          </div>

          {/* 仅悬停「今日 xxx ?」触发详情气泡，交互风格对齐「局域网代理 ?」 */}
          <div className="relative group/traffic inline-flex items-center gap-1 mt-0.5 text-[11px] text-slate-400 cursor-help tabular-nums">
            <span className="group-hover/traffic:text-blue-600 dark:group-hover/traffic:text-blue-400 transition-colors font-medium">
              今日 {formatTrafficVolume(todayBytes)}
            </span>
            <HelpCircle className="w-3 h-3 text-slate-400 group-hover/traffic:text-blue-500 transition-colors shrink-0" />

            <div
              className={`lan-tooltip-box absolute top-full ${
                tooltipAlign === 'right' ? 'left-1/2 -translate-x-1/2' : 'left-0'
              } mt-2.5 hidden group-hover/traffic:flex flex-col w-60 p-3.5 rounded-2xl bg-white dark:bg-[#181c26] text-slate-800 dark:text-slate-100 shadow-2xl border border-slate-200/80 dark:border-white/10 z-50 text-xs pointer-events-none animate-in fade-in zoom-in-95 duration-150`}
            >
              <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-white/10">
                <div className="flex items-center gap-1.5 font-bold text-blue-600 dark:text-blue-400">
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}流量统计</span>
                </div>
                <span className="text-[10px] px-2 py-0.5 rounded-md bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 font-semibold font-mono">
                  {isUp ? 'Upload' : 'Download'}
                </span>
              </div>

              <div className="p-2.5 mt-2 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 space-y-1.5 text-[11px]">
                {statsRows.map((row) => (
                  <div key={row.key} className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400 font-medium">{row.key}:</span>
                    <span className="text-blue-600 dark:text-blue-400 font-bold tabular-nums font-mono">
                      {formatTrafficVolume(row.value)}
                    </span>
                  </div>
                ))}
              </div>

              <div
                className={`lan-tooltip-arrow-top absolute bottom-full ${
                  tooltipAlign === 'right' ? 'left-1/2 -translate-x-1/2' : 'left-7'
                } -mb-[1px] border-4 border-transparent border-b-white dark:border-b-[#181c26]`}
              />
            </div>
          </div>
        </div>

        <div className="mt-1.5">
          <SparklineChart
            data={history}
            color={isUp ? '#3b82f6' : '#2563eb'}
            height={92}
            className={isUp ? 'opacity-90' : 'opacity-95'}
          />
        </div>
      </Card>
    );
  }
);

TrafficStatCard.displayName = 'TrafficStatCard';

interface TrafficMonitorSectionProps {
  coreRunning: boolean;
}

/**
 * 仪表盘实时流量与波形监控分区（独立订阅 1 秒流量推送，隔离高频重渲染）
 */
export const TrafficMonitorSection: React.FC<TrafficMonitorSectionProps> = React.memo(
  ({ coreRunning }) => {
    const [downSpeed, setDownSpeed] = useState<number>(0);
    const [upSpeed, setUpSpeed] = useState<number>(0);
    const [downSpeedUnit, setDownSpeedUnit] = useState<string>('KB/s');
    const [upSpeedUnit, setUpSpeedUnit] = useState<string>('B/s');

    const [peakDown, setPeakDown] = useState<number>(0);
    const [peakDownUnit, setPeakDownUnit] = useState<string>('KB/s');
    const [peakUp, setPeakUp] = useState<number>(0);
    const [peakUpUnit, setPeakUpUnit] = useState<string>('KB/s');
    const peakDownBytesRef = useRef<number>(0);
    const peakUpBytesRef = useRef<number>(0);

    const [trafficSummary, setTrafficSummary] = useState<TrafficPeriodSummary>(EMPTY_TRAFFIC_SUMMARY);
    const [downHistory, setDownHistory] = useState<number[]>([0, 0, 0, 0, 0]);
    const [upHistory, setUpHistory] = useState<number[]>([0, 0, 0, 0, 0]);

    useEffect(() => {
      let cancelled = false;
      window.nexlinkAPI?.core
        ?.getTrafficSummary?.()
        .then((summary) => {
          if (!cancelled && summary) {
            setTrafficSummary(summary);
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, []);

    useEffect(() => {
      if (!coreRunning) {
        setDownSpeed(0);
        setUpSpeed(0);
        setDownSpeedUnit('KB/s');
        setUpSpeedUnit('B/s');
        setDownHistory([0, 0, 0, 0]);
        setUpHistory([0, 0, 0, 0]);
        peakDownBytesRef.current = 0;
        peakUpBytesRef.current = 0;
        setPeakDown(0);
        setPeakDownUnit('KB/s');
        setPeakUp(0);
        setPeakUpUnit('KB/s');
        return;
      }

      if (!window.nexlinkAPI?.core?.onTraffic) return;

      const unsubTraffic = window.nexlinkAPI.core.onTraffic((stats: TrafficStats) => {
        const downBytes = stats.down;
        const dRate = formatRate(downBytes);
        setDownSpeed(dRate.num);
        setDownSpeedUnit(dRate.unit);

        if (downBytes > peakDownBytesRef.current) {
          peakDownBytesRef.current = downBytes;
          const dPeak = formatPeakRate(downBytes);
          setPeakDown(dPeak.num);
          setPeakDownUnit(dPeak.unit);
        }
        setDownHistory((prev) => [...prev.slice(-24), downBytes]);

        const upBytes = stats.up;
        const uRate = formatRate(upBytes);
        setUpSpeed(uRate.num);
        setUpSpeedUnit(uRate.unit);

        if (upBytes > peakUpBytesRef.current) {
          peakUpBytesRef.current = upBytes;
          const uPeak = formatPeakRate(upBytes);
          setPeakUp(uPeak.num);
          setPeakUpUnit(uPeak.unit);
        }
        setUpHistory((prev) => [...prev.slice(-24), upBytes]);

        if (stats.summary) {
          setTrafficSummary(stats.summary);
        } else {
          setTrafficSummary((prev) => ({
            ...prev,
            todayUp: stats.upTotal,
            todayDown: stats.downTotal,
            totalUp: stats.upTotal,
            totalDown: stats.downTotal,
          }));
        }
      });

      return () => {
        unsubTraffic();
      };
    }, [coreRunning]);

    return (
      <>
        <TrafficStatCard
          direction="up"
          speed={upSpeed}
          speedUnit={upSpeedUnit}
          peak={peakUp}
          peakUnit={peakUpUnit}
          todayBytes={trafficSummary.todayUp}
          sevenDayBytes={trafficSummary.sevenDayUp}
          thirtyDayBytes={trafficSummary.thirtyDayUp}
          totalBytes={trafficSummary.totalUp}
          history={upHistory}
          tooltipAlign="left"
        />
        <TrafficStatCard
          direction="down"
          speed={downSpeed}
          speedUnit={downSpeedUnit}
          peak={peakDown}
          peakUnit={peakDownUnit}
          todayBytes={trafficSummary.todayDown}
          sevenDayBytes={trafficSummary.sevenDayDown}
          thirtyDayBytes={trafficSummary.thirtyDayDown}
          totalBytes={trafficSummary.totalDown}
          history={downHistory}
          tooltipAlign="right"
        />
      </>
    );
  }
);

TrafficMonitorSection.displayName = 'TrafficMonitorSection';
