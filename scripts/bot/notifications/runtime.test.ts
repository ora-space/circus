import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './runtime.ts';
import { fakeContext } from '../../lib/testing.ts';
import { join, resolve } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('production variable enables default-disabled configuration using Actions Secrets', () => {
  const f = fakeContext(undefined, { root: resolve('.'), env: {
    CIRCUS_NOTIFICATIONS_ENABLED: 'true', FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'test-secret',
    FEISHU_RECIPIENTS_JSON: '{"HappyAuratus":{"mobile":"+8613800000000"}}',
  } });
  const settings = runtime(f.ctx, {});
  assert.equal(settings.config.enabled, true);
  assert.equal(settings.sender?.hasRecipient?.('happyauratus'), true);
  assert.equal(f.calls.length, 0);
});

test('production kill switch needs no credentials and rejects ambiguous values', () => {
  const f = fakeContext(undefined, { root: resolve('.'), env: { CIRCUS_NOTIFICATIONS_ENABLED: 'false' } });
  assert.equal(runtime(f.ctx, {}).sender, undefined);
  f.ctx.env.CIRCUS_NOTIFICATIONS_ENABLED = 'yes';
  assert.throws(() => runtime(f.ctx, {}), /必须为 true 或 false/);
});

test('there are no owner recipients: the config has none and rejects an old list', () => {
  const f = fakeContext(undefined, { root: resolve('.'), env: {} });
  assert.equal('ownerRecipients' in runtime(f.ctx, {}).config, false);
  const dir = mkdtempSync(join(tmpdir(), 'circus-runtime-'));
  try {
    const path = join(dir, 'notifications.json');
    const json = JSON.parse(readFileSync(resolve('scripts/bot/notifications/notifications.json'), 'utf8'));
    writeFileSync(path, JSON.stringify({ ...json, ownerRecipients: ['someone'] }));
    assert.throws(() => runtime(f.ctx, { config: path }), /未知字段/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
