import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface UseVirtualListOptions {
  count: number;
  itemHeight: number;
  overscan?: number;
  /** 列表内容容器（当由祖先容器滚动时传入列表容器本身；当自身滚动时也可传同一 ref） */
  containerRef: RefObject<HTMLElement | null>;
  /** 可选：显式指定滚动容器；不传时自动向上查找最近的 overflow-y 滚动祖先（含自身） */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** 每行包含的条目数（网格模式按行虚拟化时可传入列数，默认 1） */
  lanes?: number;
}

export interface VirtualRangeResult {
  startIndex: number;
  endIndex: number;
  startRow: number;
  endRow: number;
  totalRows: number;
  paddingTop: number;
  paddingBottom: number;
  recalculate: () => void;
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let curr: HTMLElement | null = el;
  while (curr) {
    const style = window.getComputedStyle(curr);
    const oy = style.overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
      return curr;
    }
    curr = curr.parentElement;
  }
  return document.documentElement;
}

/**
 * 零依赖定高虚拟列表 Hook（支持自身滚动与祖先容器滚动，支持网格按行虚拟化）
 */
export function useVirtualList({
  count,
  itemHeight,
  overscan = 6,
  containerRef,
  scrollContainerRef,
  lanes = 1,
}: UseVirtualListOptions): VirtualRangeResult {
  const safeLanes = Math.max(1, lanes);
  const totalRows = Math.ceil(count / safeLanes);

  const [rowRange, setRowRange] = useState<{ startRow: number; endRow: number }>(() => ({
    startRow: 0,
    endRow: totalRows > 0 ? Math.min(totalRows - 1, 20) : -1,
  }));

  const rafIdRef = useRef<number | null>(null);

  const recalculate = useCallback(() => {
    if (totalRows <= 0 || itemHeight <= 0) {
      setRowRange((prev) => (prev.startRow === 0 && prev.endRow === -1 ? prev : { startRow: 0, endRow: -1 }));
      return;
    }

    const listEl = containerRef.current;
    const scrollEl = scrollContainerRef?.current || findScrollContainer(listEl);
    if (!listEl || !scrollEl) {
      const fallbackEnd = Math.min(totalRows - 1, 20);
      setRowRange((prev) =>
        prev.startRow === 0 && prev.endRow === fallbackEnd ? prev : { startRow: 0, endRow: fallbackEnd }
      );
      return;
    }

    const scrollRect = scrollEl.getBoundingClientRect();
    const listRect = listEl.getBoundingClientRect();
    const viewportHeight = scrollEl.clientHeight || window.innerHeight || 720;

    // 当 listEl 就是 scrollEl 本身时，直接读取 scrollTop
    const isSelfScroll = listEl === scrollEl;
    const visibleStartPx = isSelfScroll
      ? Math.max(0, scrollEl.scrollTop)
      : Math.max(0, scrollRect.top - listRect.top);
    const visibleEndPx = isSelfScroll
      ? visibleStartPx + viewportHeight
      : Math.max(0, scrollRect.top + viewportHeight - listRect.top);

    const rawStartRow = Math.floor(visibleStartPx / itemHeight);
    const rawEndRow = Math.ceil(visibleEndPx / itemHeight);

    const nextStartRow = Math.max(0, rawStartRow - overscan);
    const nextEndRow = Math.min(totalRows - 1, Math.max(nextStartRow, rawEndRow + overscan));

    setRowRange((prev) =>
      prev.startRow === nextStartRow && prev.endRow === nextEndRow
        ? prev
        : { startRow: nextStartRow, endRow: nextEndRow }
    );
  }, [containerRef, scrollContainerRef, totalRows, itemHeight, overscan]);

  useEffect(() => {
    recalculate();

    const listEl = containerRef.current;
    const scrollEl = scrollContainerRef?.current || findScrollContainer(listEl);
    if (!scrollEl) return;

    const scheduleCalc = () => {
      if (rafIdRef.current !== null) return;
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null;
        recalculate();
      });
    };

    scrollEl.addEventListener('scroll', scheduleCalc, { passive: true });
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduleCalc);
      resizeObserver.observe(scrollEl);
      if (listEl && listEl !== scrollEl) {
        resizeObserver.observe(listEl);
      }
    } else {
      window.addEventListener('resize', scheduleCalc);
    }

    return () => {
      scrollEl.removeEventListener('scroll', scheduleCalc);
      if (resizeObserver) {
        resizeObserver.disconnect();
      } else {
        window.removeEventListener('resize', scheduleCalc);
      }
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [recalculate, containerRef, scrollContainerRef]);

  const clampedStartRow = totalRows > 0 ? Math.min(rowRange.startRow, totalRows - 1) : 0;
  const clampedEndRow = totalRows > 0 ? Math.min(Math.max(rowRange.endRow, clampedStartRow), totalRows - 1) : -1;

  const startIndex = totalRows > 0 ? clampedStartRow * safeLanes : 0;
  const endIndex = totalRows > 0 ? Math.min(count - 1, (clampedEndRow + 1) * safeLanes - 1) : -1;
  const paddingTop = clampedStartRow * itemHeight;
  const paddingBottom = totalRows > 0 && clampedEndRow >= 0 ? Math.max(0, (totalRows - clampedEndRow - 1) * itemHeight) : 0;

  return {
    startIndex,
    endIndex,
    startRow: clampedStartRow,
    endRow: clampedEndRow,
    totalRows,
    paddingTop,
    paddingBottom,
    recalculate,
  };
}
