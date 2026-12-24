import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discovered, groups, requireSystemRunner, selectFiles, systemRunId } from '../scripts/test-groups.mjs';

test('Every test belongs to exactly one group, including newly added files', () => {
  const files = ['unit', 'loopback', 'system'].flatMap(name => selectFiles(name, []));
  assert.deepEqual(files.sort(), [...discovered].sort());
  assert.throws(() => selectFiles('unit', [], groups, [...discovered, 'new.test.ts']), /Assign/);
  assert.throws(() => selectFiles('unit', [], { ...groups, unit: [...groups.unit, groups.system[0]] }), /Duplicate/);
});

test('File selection cannot switch groups or supply Node flags', () => {
  assert.deepEqual(selectFiles('unit', ['.\\tests\\test-groups.test.ts']), ['tests/test-groups.test.ts']);
  for (const name of [groups.system[0], groups.loopback[0], '../outside.test.ts', '--import', 'system']) {
    assert.throws(() => selectFiles('unit', [name]), /Outside/);
  }
});

test('System tests require a hosted Windows job and an isolated run ID', () => {
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', NEXLINK_SYSTEM_RUN_ID: 'a'.repeat(32) };
  requireSystemRunner('win32', env);
  assert.throws(() => systemRunId('win32', { ...env, RUNNER_TEMP: 'missing' }), /baseline/);
  assert.throws(() => requireSystemRunner('win32', {}));
  assert.throws(() => requireSystemRunner('linux', env));
  assert.throws(() => requireSystemRunner('win32', { ...env, RUNNER_ENVIRONMENT: 'self-hosted' }));
  assert.throws(() => requireSystemRunner('win32', { ...env, NEXLINK_SYSTEM_RUN_ID: '../' }));
});
