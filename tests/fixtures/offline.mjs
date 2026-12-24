/* global process, console */
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import childProcess from 'node:child_process';

// Install in test workers only. Node's parent test runner needs to spawn the workers.
if (process.env.NODE_TEST_CONTEXT) {
  function block(name) {
    return () => {
      const error = new Error(`Offline test attempted ${name}. Mock it or move the test to an integration group.`);
      // A production fallback may swallow the exception. Still fail the worker.
      console.error(error);
      process.exitCode = 1;
      throw error;
    };
  }

  globalThis.fetch = block('fetch');
  net.Socket.prototype.connect = block('TCP connect');
  net.Server.prototype.listen = block('TCP listen');
  dgram.createSocket = block('UDP');
  for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(api)) {
      if (/^(lookup|resolve|reverse)/.test(name)) api[name] = block(`DNS ${name}`);
    }
  }
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[name] = block(`child_process.${name}`);
  }
  syncBuiltinESMExports();
}
