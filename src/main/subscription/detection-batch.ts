import { IP_DETECTION_LIMIT_MS } from '../../shared/constants';

export class DetectionTimeout extends Error {
  constructor() {
    super(`自动识别已达到 ${IP_DETECTION_LIMIT_MS / 1000} 秒上限，本轮结果已丢弃。可选择固定协议后重试。`);
  }
}

// 一次识别共用一个截止时间。暂停只阻止分配新地址和提交结果，不延长截止时间。
export class DetectionBatch {
  private active = false;
  private gate?: { wait: Promise<void>; resume: () => void };

  setPaused(paused: boolean): boolean {
    if (!this.active) return false;
    if (paused && !this.gate) {
      let resume!: () => void;
      const wait = new Promise<void>(resolve => { resume = resolve; });
      this.gate = { wait, resume };
    } else if (!paused) {
      this.gate?.resume();
      this.gate = undefined;
    }
    return true;
  }

  get paused() {
    return this.gate?.wait;
  }

  async run<T>(parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    parent?.throwIfAborted();
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const deadline = Date.now() + IP_DETECTION_LIMIT_MS;
    const timer = setTimeout(() => controller.abort(new DetectionTimeout()), IP_DETECTION_LIMIT_MS);
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    this.active = true;
    try {
      // 即使底层没有响应取消，也要准时结束等待，拒绝迟到的结果。
      const result = await Promise.race([stopped, work(signal)]);
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw new DetectionTimeout();
      return result;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      controller.abort();
      this.setPaused(false);
      this.active = false;
    }
  }
}
