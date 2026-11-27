import type {
  DailyTrafficRecord,
  TrafficHistoryData,
  TrafficPeriodSummary,
} from '../../shared/types';

function toNonNegativeFinite(val: unknown): number {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * 格式化本地日历日期键 (YYYY-MM-DD)，避免 UTC 时差导致跨天统计偏移
 */
export function formatLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 校验并清洗磁盘加载的历史流量统计结构
 */
export function sanitizeTrafficHistory(raw: unknown): TrafficHistoryData {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
  const rawDaily = obj.daily && typeof obj.daily === 'object' ? (obj.daily as Record<string, any>) : {};
  const daily: Record<string, DailyTrafficRecord> = {};

  for (const [key, entry] of Object.entries(rawDaily)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !entry || typeof entry !== 'object') {
      continue;
    }
    const up = toNonNegativeFinite((entry as Record<string, any>).up);
    const down = toNonNegativeFinite((entry as Record<string, any>).down);
    if (up > 0 || down > 0) {
      daily[key] = { up, down };
    }
  }

  return {
    daily,
    totalUp: toNonNegativeFinite(obj.totalUp),
    totalDown: toNonNegativeFinite(obj.totalDown),
  };
}

/**
 * 累加实时上下行流量增量至当日记录与历史总计（默认永久保留全部按日记录与累计总流量）
 * @returns 是否产生有效增量变更
 */
export function recordDailyTrafficDelta(
  history: TrafficHistoryData,
  upDelta: number,
  downDelta: number,
  now: Date = new Date(),
  retainDays: number = 0
): boolean {
  const up = toNonNegativeFinite(upDelta);
  const down = toNonNegativeFinite(downDelta);
  if (up === 0 && down === 0) {
    return false;
  }

  const todayKey = formatLocalDateKey(now);
  const currentDay = history.daily[todayKey] || { up: 0, down: 0 };
  currentDay.up += up;
  currentDay.down += down;
  history.daily[todayKey] = currentDay;

  history.totalUp += up;
  history.totalDown += down;

  if (retainDays > 0) {
    const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (retainDays - 1));
    const cutoffKey = formatLocalDateKey(cutoffDate);
    for (const dateKey of Object.keys(history.daily)) {
      if (dateKey < cutoffKey) {
        delete history.daily[dateKey];
      }
    }
  }

  return true;
}

/**
 * 聚合计算 今日 / 近 7 日 / 近 30 日 / 历史总累计 上下行流量 (字节)
 */
export function computeTrafficSummary(
  history: TrafficHistoryData,
  now: Date = new Date()
): TrafficPeriodSummary {
  let todayUp = 0;
  let todayDown = 0;
  let sevenDayUp = 0;
  let sevenDayDown = 0;
  let thirtyDayUp = 0;
  let thirtyDayDown = 0;

  for (let offset = 0; offset < 30; offset++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = formatLocalDateKey(d);
    const record = history.daily[key];
    if (!record) continue;

    const up = toNonNegativeFinite(record.up);
    const down = toNonNegativeFinite(record.down);

    if (offset === 0) {
      todayUp = up;
      todayDown = down;
    }
    if (offset < 7) {
      sevenDayUp += up;
      sevenDayDown += down;
    }
    thirtyDayUp += up;
    thirtyDayDown += down;
  }

  return {
    todayUp,
    todayDown,
    sevenDayUp,
    sevenDayDown,
    thirtyDayUp,
    thirtyDayDown,
    totalUp: Math.max(toNonNegativeFinite(history.totalUp), thirtyDayUp),
    totalDown: Math.max(toNonNegativeFinite(history.totalDown), thirtyDayDown),
  };
}
