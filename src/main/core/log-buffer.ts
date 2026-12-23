/**
 * Mihomo 核心日志解析、内存缓冲与磁盘轮转清理器
 */

import fs from 'fs';
import path from 'path';
import type { LogItem } from '../../shared/types';

// 保留排障上下文，去除订阅 URL、分享链接与常见认证字段。
export function redactLog(text: string): string {
  return text
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s"'<>]+/gi, '[链接已隐藏]')
    .replace(/(\b(?:authorization|proxy-authorization|password|passwd|token|secret|uuid|private-key|api-key)\b["']?\s*[:=]\s*)[^\r\n]+/gi, '$1[已隐藏]');
}

export class MihomoLogBuffer {
  private logDir: string = '';
  private logPath: string = '';
  private crashLogPath: string = '';
  private logItems: LogItem[] = [];
  private onLogCallback?: (log: LogItem) => void;

  public configure(logDir: string, logPath: string, crashLogPath: string): void {
    this.logDir = logDir;
    this.logPath = logPath;
    this.crashLogPath = crashLogPath;
  }

  public setOnLog(onLog?: (log: LogItem) => void): void {
    this.onLogCallback = onLog;
  }

  /**
   * 准备并轮转日志文件，避免单文件无限增长
   */
  public rotateLogs(): void {
    try {
      if (this.logPath && fs.existsSync(this.logPath)) {
        const stats = fs.statSync(this.logPath);
        if (stats.size > 2 * 1024 * 1024) {
          const bakPath = path.join(this.logDir, 'mihomo.log.bak');
          if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
          fs.renameSync(this.logPath, bakPath);
          console.log('[MihomoProcess] 日志超出 2MB，已完成自动轮转');
        }
      }
    } catch (err: any) {
      console.warn('[MihomoProcess] 日志轮转警告:', err.message);
    }
  }

  /**
   * 自动清理超过 7 天的历史日志文件
   */
  public cleanExpiredLogs(maxDays = 7): void {
    try {
      if (!this.logDir || !fs.existsSync(this.logDir)) return;
      const now = Date.now();
      const maxAgeMs = maxDays * 24 * 60 * 60 * 1000;
      const files = fs.readdirSync(this.logDir);
      for (const file of files) {
        if (!file.endsWith('.log') && !file.endsWith('.bak')) continue;
        const filePath = path.join(this.logDir, file);
        try {
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs > maxAgeMs) {
            fs.unlinkSync(filePath);
            console.log(`[MihomoProcess] 已按 7 天保存标准自动清理过期历史日志: ${file}`);
          }
        } catch {
          // ignore
        }
      }
    } catch (err: any) {
      console.warn('[MihomoProcess] 检查清理过期日志异常:', err.message);
    }
  }

  /**
   * 向内存循环缓冲区写入一条日志，并推送到渲染进程
   */
  public pushLog(
    levelOrItem: 'debug' | 'info' | 'warn' | 'error' | Partial<LogItem>,
    messageText?: string,
    rawTime?: string
  ): LogItem {
    let actualLevel: 'debug' | 'info' | 'warn' | 'error' = 'info';
    let actualMessage = '';
    let actualTime = rawTime;

    if (typeof levelOrItem === 'object' && levelOrItem !== null) {
      actualLevel = levelOrItem.level || 'info';
      actualMessage = levelOrItem.message || '';
      actualTime = levelOrItem.time || rawTime;
    } else {
      actualLevel = levelOrItem || 'info';
      actualMessage = messageText || '';
    }

    const now = new Date();
    const timeStr =
      actualTime ||
      `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(
        now.getHours()
      ).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(
        now.getSeconds()
      ).padStart(2, '0')}`;
    const item: LogItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: timeStr,
      level: actualLevel,
      message: redactLog(actualMessage.trim()),
    };
    this.logItems.push(item);
    if (this.logItems.length > 1000) {
      this.logItems.splice(0, this.logItems.length - 1000);
    }
    this.onLogCallback?.(item);
    return item;
  }

  /**
   * 解析 Mihomo 单行日志文本为标准 LogItem
   */
  public parseLogLine(rawLine: string): LogItem | null {
    const line = redactLog(rawLine.trim());
    if (!line || line.startsWith('--- NexLink Mihomo')) return null;

    let level: 'debug' | 'info' | 'warn' | 'error' = 'info';
    let message = line;
    let timeStr: string | undefined = undefined;

    const timeMatch = line.match(/time="([^"]+)"/);
    if (timeMatch) {
      try {
        const d = new Date(timeMatch[1]);
        if (!isNaN(d.getTime())) {
          timeStr = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(
            d.getHours()
          ).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
        }
      } catch {
        // ignore
      }
    }

    const levelMatch = line.match(/\blevel=([a-zA-Z]+)\b/i);
    if (levelMatch) {
      const lvl = levelMatch[1].toLowerCase();
      if (lvl === 'warning' || lvl === 'warn') level = 'warn';
      else if (lvl === 'error' || lvl === 'fatal') level = 'error';
      else if (lvl === 'debug') level = 'debug';
      else level = 'info';
    } else {
      if (/^ERR\b|\[ERROR\]/i.test(line)) level = 'error';
      else if (/^WRN\b|\[WARN\]|warning/i.test(line)) level = 'warn';
      else if (/^DBG\b|\[DEBUG\]/i.test(line)) level = 'debug';
    }

    const msgMatch = line.match(/\bmsg="([^"]+)"/);
    if (msgMatch) {
      message = msgMatch[1];
    } else if (timeMatch || levelMatch) {
      message = line
        .replace(/time="[^"]*"\s*/g, '')
        .replace(/level=[a-zA-Z]+\s*/g, '')
        .trim();
    }

    if (!message) return null;

    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time:
        timeStr ||
        (() => {
          const now = new Date();
          return `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(
            now.getHours()
          ).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
        })(),
      level,
      message,
    };
  }

  /**
   * 从磁盘读取最近 N 行历史日志填入内存缓存
   */
  public loadRecentLogsFromDisk(maxLines = 200): void {
    try {
      if (!this.logPath || !fs.existsSync(this.logPath)) return;
      const content = fs.readFileSync(this.logPath, 'utf8');
      const lines = content.split('\n').filter(Boolean);
      const recentLines = lines.slice(-maxLines);
      for (const line of recentLines) {
        const item = this.parseLogLine(line);
        if (item) {
          this.logItems.push(item);
        }
      }
      if (this.logItems.length > 1000) {
        this.logItems.splice(0, this.logItems.length - 1000);
      }
    } catch (err: any) {
      console.warn('[MihomoProcess] 加载磁盘历史日志失败:', err.message);
    }
  }

  /**
   * 实时解析并推送 stdout/stderr 输出
   */
  public parseAndPushStdout(text: string): void {
    const lines = text.split('\n');
    for (const raw of lines) {
      const item = this.parseLogLine(raw);
      if (item) {
        this.pushLog(item);
      }
    }
  }

  /**
   * 获取最近内存缓存的日志 (最多 1000 条)
   */
  public getLogs(): LogItem[] {
    if (this.logItems.length === 0) {
      this.loadRecentLogsFromDisk(200);
    }
    return [...this.logItems];
  }

  public clearLogs(): void {
    this.logItems = [];
    try {
      if (this.logPath && fs.existsSync(this.logPath)) fs.writeFileSync(this.logPath, '', 'utf8');
      if (this.crashLogPath && fs.existsSync(this.crashLogPath)) fs.writeFileSync(this.crashLogPath, '', 'utf8');
      console.log('[MihomoProcess] 已清空 mihomo.log 与 crash.log');
    } catch (err: any) {
      console.warn('[MihomoProcess] 清理日志异常:', err.message);
    }
  }
}
