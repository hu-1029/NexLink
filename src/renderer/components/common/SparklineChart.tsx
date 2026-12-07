import React, { useId } from 'react';

interface SparklineChartProps {
  data: number[];
  color?: string;
  height?: number;
  className?: string;
}

const MIN_SCALE_CEILING_BYTES = 512;
const HEADROOM_FACTOR = 1.04;

/**
 * 计算自适应归一化高度比例 (0~1)：
 * - 全 0 流量返回全 0（底部平直线）
 * - 低速时自动采用小基准上限并使用平方根视觉拉伸，让正常波动落在中高区间
 * - 突发 MB/s 甚至几十 MB/s 时，基准上限随窗口峰值同步上调，避免冲顶溢出
 */
export function computeSparklineRatios(points: number[]): number[] {
  const safePoints = points.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const windowMax = Math.max(...safePoints, 0);
  if (windowMax <= 0) {
    return safePoints.map(() => 0);
  }

  const ceiling = Math.max(windowMax * HEADROOM_FACTOR, MIN_SCALE_CEILING_BYTES);
  return safePoints.map((val) => {
    if (val <= 0) return 0;
    return Math.sqrt(Math.min(val / ceiling, 1));
  });
}

/**
 * 现代轻量级 SVG 平滑波浪走势图 (Bézier Smooth Sparkline)
 * 无外部重型图表库依赖，零开销，平滑渲染网速波浪曲线
 */
export const SparklineChart: React.FC<SparklineChartProps> = React.memo(({
  data,
  color = '#3b82f6',
  height = 68,
  className = '',
}) => {
  const gradientId = useId();

  // 保证至少有 2 个点以绘制线条
  const points = data.length >= 2 ? data : [0, ...data, 0];
  const ratios = computeSparklineRatios(points);

  const width = 240;
  const h = height;
  const paddingY = 3;
  const effectiveHeight = h - paddingY * 2;

  // 将归一化比例转换为 SVG 坐标点
  const coords: Array<[number, number]> = ratios.map((ratio, idx) => {
    const x = (idx / (ratios.length - 1)) * width;
    const y = h - paddingY - ratio * effectiveHeight;
    return [x, y];
  });

  // 使用三次贝塞尔曲线生成平滑路径
  let pathD = `M ${coords[0][0]} ${coords[0][1]}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const [x0, y0] = coords[i];
    const [x1, y1] = coords[i + 1];
    const cpx1 = x0 + (x1 - x0) / 2;
    const cpy1 = y0;
    const cpx2 = x0 + (x1 - x0) / 2;
    const cpy2 = y1;
    pathD += ` C ${cpx1} ${cpy1}, ${cpx2} ${cpy2}, ${x1} ${y1}`;
  }

  // 闭合底部区域路径用于渐变填充
  const areaD = `${pathD} L ${width} ${h} L 0 ${h} Z`;

  return (
    <div
      style={{ height: `${h}px` }}
      className={`w-full overflow-hidden pointer-events-none select-none ${className}`}
    >
      <svg
        viewBox={`0 0 ${width} ${h}`}
        className="w-full h-full overflow-visible"
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="70%" stopColor={color} stopOpacity="0.08" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {/* 波浪半透明渐变区域 */}
        <path d={areaD} fill={`url(#${gradientId})`} />
        {/* 顶部主波浪线条 */}
        <path
          d={pathD}
          fill="none"
          stroke={color}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
});

SparklineChart.displayName = 'SparklineChart';
