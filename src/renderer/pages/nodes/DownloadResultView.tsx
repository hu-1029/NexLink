import React from 'react';
import { DOWNLOAD_MODES } from '../../../shared/constants';
import type { DownloadEnd, DownloadTest, ProxyNode } from '../../../shared/types';

const outcomes: Record<DownloadEnd, [string, string]> = {
  limit: ['完成', '达到目标采样量'],
  window: ['完成', '采样时间结束'],
  complete: ['完成', '测速源已发送完整响应'],
  core: ['核心异常', '独立测速核心未就绪或已退出，请检查内核文件及配置'],
  invalid: ['配置无效', '节点配置无法用于测速，请检查地址、端口及协议参数'],
  selection: ['切换失败', '测速核心未能切换到此节点，未发起下载'],
  timeout: ['连接超时', '等待连接或首个数据包超时'],
  tunnel: ['连接失败', '无法通过此节点建立下载隧道'],
  transfer: ['传输失败', 'TLS 握手失败或下载连接中断'],
  response: ['响应异常', '测速源未返回成功的下载响应'],
  content: ['内容异常', '测速源返回了网页或文本，已排除该样本'],
  encoding: ['编码异常', '测速源返回了压缩或其他编码的内容，无法直接计算下载速度'],
  insufficient: ['样本不足', '未取得至少 64 KiB 的有效样本或采样时间过短'],
  cancelled: ['已停止', '已取消本次测速'],
};

export function formatDownloadSpeedText(bps?: number, test?: DownloadTest): string {
  if (typeof bps !== 'number') return '测速';
  if (bps < 0) return (test && outcomes[test.end]?.[0]) || '失败';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

export function sampleSize(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GiB';
  if (bytes >= 1024 ** 2) return Number((bytes / 1024 ** 2).toFixed(2)) + ' MiB';
  if (bytes >= 1024) return Number((bytes / 1024).toFixed(1)) + ' KiB';
  return bytes + ' B';
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

export function testedTime(timestamp?: number) {
  return timestamp && Number.isFinite(new Date(timestamp).getTime()) ? timeFormat.format(timestamp) : '时间未知';
}

function outcome(test: DownloadTest) {
  const reason = outcomes[test.end]?.[1] ?? '未记录原因';
  return test.status ? `${reason}（HTTP ${test.status}）` : reason;
}

function sample(test: DownloadTest) {
  return `${sampleSize(test.sampleBytes)} / ${test.sampleMs} ms`;
}

export function downloadSummary(test?: DownloadTest) {
  if (!test) return '历史结果，时间和采样信息未知';
  return [
    testedTime(test.testedAt), outcome(test), test.source,
    test.source && sample(test), test.delayMethod ? `${test.delayMethod} 延迟` : '已跳过延迟测试',
  ].filter(Boolean).join(' · ');
}

export const DownloadResultView: React.FC<{ node: ProxyNode }> = ({ node }) => {
  const { downloadSpeed, downloadTest: test } = node;
  if (downloadSpeed === undefined) return null;
  return (
    <section className="rounded-xl bg-slate-50 dark:bg-white/5 p-3.5 text-xs font-sans text-slate-600 dark:text-slate-300 space-y-2">
      <div className="flex justify-between items-baseline gap-2 flex-wrap">
        <strong className="text-slate-800 dark:text-slate-100">上次下载 · {formatDownloadSpeedText(downloadSpeed, test)}</strong>
        <span className="text-[11px] tabular-nums">{testedTime(test?.testedAt)}</span>
      </div>
      {test ? <>
        <p className={downloadSpeed < 0 ? 'text-rose-600 dark:text-rose-400' : ''}>{outcome(test)}</p>
        {test.source && <p className="break-all">{test.attempts > 1 ? `第 ${test.attempts} 个测速源` : '测速源'} · {test.source}</p>}
        <p className="tabular-nums">
          {DOWNLOAD_MODES[test.mode]?.label} · {test.delayMethod ? test.delayMethod + ' 延迟' : '已跳过延迟测试'}
          {test.source && ` · 采样 ${sample(test)}`}
        </p>
        {downloadSpeed > 0 && test.sampleMs < 50 && <p>采样短于 50 ms，按 50 ms 计算速度。</p>}
      </> : <p>旧版结果未记录采样详情。</p>}
    </section>
  );
};
