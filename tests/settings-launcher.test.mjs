import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSettingsStore, DEFAULT_SETTINGS, sanitizeSettingsPatch } from '../lib/settings.mjs';
import { installPlugin, manualLaunchCommand, planWindowsShortcutPatch, psSingleQuote, uninstallPlugin } from '../lib/launcher.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('settings store', () => {
  it('sanitizes invalid types and unknown keys, persists changes, and notifies subscribers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-settings-'));
    try {
      assert.deepEqual(sanitizeSettingsPatch({ enabled: 'yes', language: 'fr', composerQuota: false, bogus: 1 }), {
        composerQuota: false
      });

      const store = createSettingsStore(dir);
      assert.equal(store.get().enabled, DEFAULT_SETTINGS.enabled);

      const seen = [];
      const unsub = store.subscribe(s => seen.push(s));
      store.set({ composerQuotaWindow: '5h', composerIndicatorCompact: true });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].composerQuotaWindow, '5h');
      assert.equal(seen[0].composerIndicatorCompact, true);

      // No-op write should not re-emit
      store.set({ composerQuotaWindow: '5h' });
      assert.equal(seen.length, 1);
      unsub();

      // Reload from disk verifies persistence
      const reloaded = createSettingsStore(dir);
      assert.equal(reloaded.get().composerQuotaWindow, '5h');
      assert.equal(reloaded.get().composerIndicatorCompact, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('launcher shortcut safety & install/uninstall lifecycle', () => {
  it('preserves custom wrapper scripts and existing proxy flags on Windows shortcuts', () => {
    // Must NEVER clobber wrapper scripts like Antigravity-Proxy.cmd
    const wrapper = planWindowsShortcutPatch({
      targetPath: 'C:\\Windows\\System32\\cmd.exe',
      args: '/d /c ""C:\\Users\\example\\Tools\\Antigravity-Proxy.cmd""'
    });
    assert.equal(wrapper.action, 'skip');
    assert.equal(wrapper.reason, 'non-direct-target');

    // Direct Antigravity.exe with existing proxy flag: append debug port while keeping --proxy-server
    const withProxy = planWindowsShortcutPatch({
      targetPath: 'C:\\Users\\example\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      args: '--proxy-server=http://127.0.0.1:8080'
    });
    assert.equal(withProxy.action, 'patch');
    assert.equal(
      withProxy.nextArgs,
      '--proxy-server=http://127.0.0.1:8080 --remote-debugging-port=0 --remote-debugging-address=127.0.0.1'
    );

    // Already configured: noop
    const configured = planWindowsShortcutPatch({
      targetPath: 'C:\\Users\\example\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      args: '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --proxy-server=http://127.0.0.1:8080'
    });
    assert.equal(configured.action, 'noop');

    // Cross-platform Windows manual launch command & safe PowerShell single-quote escaping
    assert.equal(
      manualLaunchCommand({ platform: 'win32', env: {}, home: 'C:\\Users\\example' }),
      '"C:\\Users\\example\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1'
    );
    assert.equal(
      psSingleQuote("C:\\Users\\O'Brien\\$HOME\\$(calc)`n"),
      "'C:\\Users\\O''Brien\\$HOME\\$(calc)`n'"
    );
  });

  it('installs, replaces agy-powertools cleanly, and uninstalls without affecting other plugins', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'agy-qt-home-'));
    try {
      const cfgDir = join(fakeHome, '.gemini', 'config');
      mkdirSync(cfgDir, { recursive: true });
      const cfgPath = join(cfgDir, 'config.json');
      writeFileSync(cfgPath, JSON.stringify({
        plugins: {
          'agy-powertools': { enabled: true },
          'gemini-neko-cockpit': { enabled: true }
        },
        userSettings: { themeMode: 'THEME_MODE_LIGHT' }
      }, null, 2));

      const res = installPlugin({
        source: REPO_ROOT,
        home: fakeHome,
        replacePowertools: true,
        configureShortcuts: false
      });
      assert.equal(res.ok, true);
      assert.equal(existsSync(join(res.installedDir, 'plugin.json')), true);
      assert.equal(existsSync(join(res.installedDir, 'sidecars', 'telemetry', 'main.mjs')), true);

      const afterInstall = JSON.parse(readFileSync(cfgPath, 'utf8'));
      assert.equal(afterInstall.plugins['agy-quota-telemetry'].enabled, true);
      assert.equal(afterInstall.plugins['agy-powertools'].enabled, false);
      assert.equal(afterInstall.plugins['gemini-neko-cockpit'].enabled, true);
      assert.equal(afterInstall.userSettings.themeMode, 'THEME_MODE_LIGHT');

      const unRes = uninstallPlugin({ home: fakeHome });
      assert.equal(unRes.ok, true);
      assert.equal(existsSync(res.installedDir), false);

      const afterUninstall = JSON.parse(readFileSync(cfgPath, 'utf8'));
      assert.equal('agy-quota-telemetry' in afterUninstall.plugins, false);
      assert.equal(afterUninstall.plugins['gemini-neko-cockpit'].enabled, true);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('upgrades in-place while sidecar CWD is locked and migrates agy-powertools settings on first replacement', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'agy-qt-upgrade-'));
    let child = null;
    try {
      const upstreamDir = join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
      mkdirSync(upstreamDir, { recursive: true });
      writeFileSync(join(upstreamDir, 'settings.json'), JSON.stringify({
        language: 'en',
        hideClaudeQuota: true,
        composerIndicatorCompact: true,
        unknownUpstreamKey: 42
      }, null, 2));

      const first = installPlugin({
        source: REPO_ROOT,
        home: fakeHome,
        replacePowertools: true,
        configureShortcuts: false
      });
      assert.equal(first.migratedSettings, true);
      const migrated = JSON.parse(readFileSync(join(first.dataDir, 'settings.json'), 'utf8'));
      assert.equal(migrated.language, 'en');
      assert.equal(migrated.hideClaudeQuota, true);
      assert.equal(migrated.composerIndicatorCompact, true);
      assert.equal('unknownUpstreamKey' in migrated, false);

      // Simulate running Antigravity sidecar locking sidecars/telemetry as its CWD on Windows
      child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        cwd: join(first.installedDir, 'sidecars', 'telemetry')
      });
      await new Promise(r => setTimeout(r, 150));

      const second = installPlugin({
        source: REPO_ROOT,
        home: fakeHome,
        replacePowertools: true,
        configureShortcuts: false
      });
      assert.equal(second.ok, true);
      assert.equal(second.migratedSettings, false);
    } finally {
      if (child) {
        child.kill();
        await new Promise(r => child.once('exit', r));
      }
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
