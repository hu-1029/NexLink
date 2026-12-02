import type { CoreLifecycleState } from '../../shared/types';

export interface CoreStatusStyleTokens {
  pillClass: string;
  softBadgeClass: string;
  textClass: string;
  dotClass: string;
}

const CORE_STATUS_STYLE_MAP: Record<CoreLifecycleState, CoreStatusStyleTokens> = {
  starting: {
    pillClass: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20',
    softBadgeClass:
      'bg-blue-50 text-blue-600 border-blue-200/60 dark:bg-blue-500/10 dark:text-blue-400 dark:border-blue-500/20',
    textClass: 'text-blue-600 dark:text-blue-400',
    dotClass: 'bg-blue-500 animate-pulse',
  },
  running: {
    pillClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
    softBadgeClass:
      'bg-emerald-50 text-emerald-600 border-emerald-200/60 dark:bg-emerald-500/10 dark:text-emerald-400 dark:border-emerald-500/20',
    textClass: 'text-emerald-600 dark:text-emerald-400',
    dotClass: 'bg-emerald-500 animate-pulse',
  },
  stopping: {
    pillClass: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
    softBadgeClass:
      'bg-amber-50 text-amber-600 border-amber-200/60 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20',
    textClass: 'text-amber-600 dark:text-amber-400',
    dotClass: 'bg-amber-500 animate-pulse',
  },
  stopped: {
    pillClass: 'bg-slate-200/80 text-slate-500 dark:bg-white/10 dark:text-slate-400 border-transparent',
    softBadgeClass:
      'bg-slate-100 text-slate-500 border-slate-200/60 dark:bg-white/5 dark:text-slate-400 dark:border-white/10',
    textClass: 'text-slate-400',
    dotClass: 'bg-slate-400',
  },
};

export function getCoreStatusStyles(state: CoreLifecycleState): CoreStatusStyleTokens {
  return CORE_STATUS_STYLE_MAP[state] || CORE_STATUS_STYLE_MAP.stopped;
}
