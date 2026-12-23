import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { SafeStorage } from 'electron';

export type KeyProtection = Pick<SafeStorage, 'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>;
const prefix = 'NexLink-v1:';
const databases = ['subscriptions.json', 'nodes.json'];
const orphanSuffix = /^(?:\.bak)?\.tmp_(?:\d{13}_\d+_[a-z0-9]{6}|[a-f0-9]{24})$/;

function replaceFile(file: string, content: string | Buffer) {
  const tmp = file + '.tmp_' + randomBytes(12).toString('hex');
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// safeStorage 仅在启动时包装随机数据密钥。同步退出刷盘不需要等待 Electron IPC。
export class PrivateFiles {
  private constructor(private dir: string, private key: Buffer) {}

  static async open(dir: string, protection: KeyProtection) {
    if (!await protection.isAsyncEncryptionAvailable()) throw new Error('系统凭据保护暂不可用');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'credentials.key');
    let key: Buffer | undefined;
    let wrapped: Buffer | undefined;
    for (const candidate of [file, file + '.bak']) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const bytes = fs.readFileSync(candidate);
        const { result, shouldReEncrypt } = await protection.decryptStringAsync(bytes);
        if (!/^[a-f0-9]{64}$/.test(result)) continue;
        key = Buffer.from(result, 'hex');
        if (!shouldReEncrypt) wrapped = bytes;
        break;
      } catch { /* 尝试备用密钥 */ }
    }
    if (!key) {
      if (fs.existsSync(file) || fs.existsSync(file + '.bak')) throw new Error('无法解锁本地数据库');
      key = randomBytes(32);
    }
    const files = new PrivateFiles(dir, key);
    // 写入任何文件前先验证现有数据。密钥丢失、用户变更或双份损坏时禁止以空库覆盖。
    const snapshots = databases.map(name => files.read(name));
    if (!wrapped) {
      wrapped = await protection.encryptStringAsync(key.toString('hex'));
      if ((await protection.decryptStringAsync(wrapped)).result !== key.toString('hex')) {
        throw new Error('系统凭据保护验证失败');
      }
    }
    for (const candidate of [file, file + '.bak']) {
      if (!fs.existsSync(candidate) || !fs.readFileSync(candidate).equals(wrapped)) replaceFile(candidate, wrapped);
    }
    for (const [i, name] of databases.entries()) {
      const snapshot = snapshots[i];
      if (!snapshot) continue;
      const primary = path.join(dir, name);
      if (!snapshot.sealed || snapshot.recovered) files.write(name, JSON.stringify(snapshot.data));
      else if (!fs.existsSync(primary + '.bak') || fs.readFileSync(primary + '.bak', 'utf8') !== snapshot.sealed) {
        replaceFile(primary + '.bak', snapshot.sealed);
      }
      // 主库和镜像均已就绪后，仅清理本库的旧版明文临时文件和新版加密临时文件。
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith(name) && orphanSuffix.test(entry.name.slice(name.length))) {
          fs.unlinkSync(path.join(dir, entry.name));
        }
      }
    }
    return files;
  }

  static handles(name: string) { return databases.includes(name); }

  private seal(name: string, json: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    return prefix + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  read(name: string) {
    const file = path.join(this.dir, name);
    let found = false;
    let sawSealed = false;
    let legacy: { data: unknown[]; sealed: undefined; recovered: boolean } | undefined;
    for (const candidate of [file, file + '.bak']) {
      if (!fs.existsSync(candidate)) continue;
      found = true;
      try {
        const content = fs.readFileSync(candidate, 'utf8');
        const sealed = content.startsWith(prefix) ? content : undefined;
        let json = content;
        if (sealed) {
          sawSealed = true;
          const bytes = Buffer.from(content.slice(prefix.length), 'base64');
          const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
          cipher.setAAD(Buffer.from(name));
          cipher.setAuthTag(bytes.subarray(12, 28));
          json = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
        }
        const data = JSON.parse(json);
        if (!Array.isArray(data)) continue;
        if (sealed) return { data, sealed, recovered: candidate !== file };
        legacy ??= { data, sealed: undefined, recovered: candidate !== file };
      } catch { /* 不将含输入片段的解析异常写入日志 */ }
    }
    // 迁移中断时优先使用已认证的快照，不能因无法解锁而退回旧的明文备份。
    if (!sawSealed && legacy) return legacy;
    if (found) throw new Error('本地数据库及备份均无法读取');
  }

  // 备份是同一份已提交快照的镜像，不能通过恢复找回已删除的订阅。
  write(name: string, json: string) {
    writeMirror(path.join(this.dir, name), this.seal(name, json));
  }

  async writeAsync(name: string, json: string, superseded: () => boolean) {
    return writeMirrorAsync(path.join(this.dir, name), this.seal(name, json), superseded);
  }
}

export function writeMirror(file: string, content: string) {
  replaceFile(file, content);
  replaceFile(file + '.bak', content);
}

export async function writeMirrorAsync(file: string, content: string, superseded: () => boolean) {
  const tmp = file + '.tmp_' + randomBytes(12).toString('hex');
  try {
    for (const target of [file, file + '.bak']) {
      await fs.promises.writeFile(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
      if (superseded()) return { written: false, superseded: true };
      // 检查与替换之间不让出事件循环，避免退出时的同步写被旧队列覆盖。
      fs.renameSync(tmp, target);
    }
    return { written: true, superseded: false };
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}
