import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createSettingsStore, DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { renderSidecarHtml, startSidecarWebUi } from '../lib/sidecar-ui.mjs';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

describe('sidecar web UI server', () => {
  it('serves HTML, enforces token auth on API, and persists settings updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-ui-'));
    const port = await freePort();
    const token = 'secret-test-token';
    const settings = createSettingsStore(dir);
    const close = await startSidecarWebUi({
      port,
      token,
      version: '1.0.0',
      getStatus: async () => ({ connected: true, mode: 'event-driven', attachedTargets: 1, settings: settings.get() }),
      onSetSettings: patch => settings.set(patch)
    });

    try {
      const htmlRes = await fetch(`${close.origin}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /Quota &amp; Telemetry/);

      // Unauthorized API call should return 401
      const unauth = await fetch(`${close.origin}/api/status`);
      assert.equal(unauth.status, 401);

      // Authorized status call
      const statusRes = await fetch(`${close.origin}/api/status`, {
        headers: { 'X-Sidecar-Token': token }
      });
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.connected, true);
      assert.equal(statusJson.settings.composerQuota, true);

      // Authorized settings update
      const postRes = await fetch(`${close.origin}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
        body: JSON.stringify({ composerQuotaHalo: false, language: 'en' })
      });
      assert.equal(postRes.status, 200);
      const postJson = await postRes.json();
      assert.equal(postJson.ok, true);
      assert.equal(postJson.settings.composerQuotaHalo, false);
      assert.equal(postJson.settings.language, 'en');
      assert.equal(settings.get().language, 'en');

      // Verify all non-language settings are exposed in UI HTML and no raw innerHTML is used
      const html = renderSidecarHtml({ version: '1.0.0' });
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (key === 'language') continue;
        assert.ok(html.includes(`data-key="${key}"`), `Missing Sidecar UI control for ${key}`);
      }
      assert.equal(html.includes('innerHTML'), false, 'Sidecar UI should avoid innerHTML interpolation');
      assert.ok(html.includes('data-i18n="optBoth"'), 'Dropdown options should be localized');
    } finally {
      await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
