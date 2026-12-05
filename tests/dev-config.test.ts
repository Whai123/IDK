import { test } from 'node:test';
import assert from 'node:assert/strict';
import config, { devServerHost } from '../vite.config.ts';

test('the development server listens on loopback unless STARTUP_DEV_HOST opts in', () => {
  assert.equal(devServerHost({}), '127.0.0.1');
  assert.equal(devServerHost({ STARTUP_DEV_HOST: '  ' }), '127.0.0.1');
  assert.equal(devServerHost({ STARTUP_DEV_HOST: '0.0.0.0' }), '0.0.0.0');
  const server = (config as { server?: { host?: unknown } }).server;
  assert.equal(server?.host, devServerHost(process.env), 'the exported config uses the same host');
  if (!process.env.STARTUP_DEV_HOST) assert.equal(server?.host, '127.0.0.1');
});
