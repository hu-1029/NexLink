import { after } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export function createTestRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-core-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime);
  for (const name of ['geoip.metadb', 'geosite.dat']) {
    fs.copyFileSync(path.resolve('resources/rules', name), path.join(runtime, name));
  }
  return runtime;
}

export async function allocateFreePort(avoidPorts: number[] = []): Promise<number> {
  for (let i = 0; i < 10; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const assigned = typeof addr === 'object' && addr ? addr.port : 0;
        server.close((err) => (err ? reject(err) : resolve(assigned)));
      });
    });
    if (port > 0 && port <= 65533 && !avoidPorts.includes(port)) {
      return port;
    }
  }
  throw new Error('无法分配到空闲测试端口');
}
