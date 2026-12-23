import { app, safeStorage } from 'electron';
import { StorageManager } from '../../src/main/storage/store';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const dir = path.join(__dirname, 'database');
const marker = 'Synthetic_F07_Electron';
const phase = process.argv.at(-1);
const log = (value: string) => fs.appendFileSync(path.join(__dirname, 'result.txt'), value + '\n');

app.whenReady().then(async () => {
  assert.equal(await safeStorage.isAsyncEncryptionAvailable(), true);
  const store = new StorageManager();
  await store.initializeProtected(dir, safeStorage);
  if (phase === 'write') {
    store.saveSubscriptions([{
      id: 'a', name: 'Demo', type: 'remote', url: 'https://example.org/' + marker,
      status: 'ok', nodeCount: 1, updatedAt: '',
    }]);
    await store.saveNodesAsync([{
      id: 'i', name: 'Demo', type: 'http', server: '192.0.2.1', port: 80,
      subscriptionId: 'a', protocolConfig: { password: marker },
    }]);
  } else if (phase === 'recover') {
    assert.match(JSON.stringify(store.getNodes()[0].protocolConfig), new RegExp(marker));
    assert.ok(store.getSubscriptions()[0].url?.includes(marker));
    store.saveSubscriptions([]);
    await store.saveNodesAsync([]);
  } else {
    assert.equal(phase, 'removed');
    assert.equal(store.getNodes().length, 0);
    assert.equal(store.getSubscriptions().length, 0);
  }
  for (const file of fs.readdirSync(dir)) {
    assert.ok(!fs.readFileSync(path.join(dir, file)).includes(marker));
  }
  log(process.versions.electron + ' ' + phase + ' OK');
  app.exit(0);
}).catch(error => {
  log(error.stack);
  app.exit(1);
});
