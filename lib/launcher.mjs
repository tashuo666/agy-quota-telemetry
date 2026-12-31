import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { PLUGIN_ID, pluginPaths } from './paths.mjs';
import { DEFAULT_SETTINGS, sanitizeSettingsPatch } from './settings.mjs';

const COPY_ITEMS = [
  'package.json',
  'plugin.json',
  'LICENSE',
  'assets',
  'lib',
  'sidecars'
];

export const DEBUG_PORT_ARGS = '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1';

export function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

export function manualLaunchCommand({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    return `"${win32.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe')}" ${DEBUG_PORT_ARGS}`;
  }
  if (platform === 'darwin') {
    return `open -a Antigravity --args ${DEBUG_PORT_ARGS}`;
  }
  return `antigravity ${DEBUG_PORT_ARGS}`;
}

/**
 * Pure helper to determine whether a Windows shortcut should be patched.
 * CRITICAL: Never overwrite custom wrapper scripts (e.g., Antigravity-Proxy.cmd)
 * and never strip existing user/plugin flags (e.g., --proxy-server=...).
 */
export function planWindowsShortcutPatch({ targetPath = '', args = '' } = {}) {
  const cleanTarget = String(targetPath || '').trim();
  const cleanArgs = String(args || '').trim();
  if (!cleanTarget) return { action: 'skip', reason: 'empty-target', nextArgs: cleanArgs };
  if (win32.basename(cleanTarget).toLowerCase() !== 'antigravity.exe') {
    return { action: 'skip', reason: 'non-direct-target', nextArgs: cleanArgs };
  }
  const hasPort = /(?:^|\s)--remote-debugging-port(?:=|\s)/i.test(cleanArgs);
  const hasAddr = /(?:^|\s)--remote-debugging-address(?:=|\s)/i.test(cleanArgs);
  if (hasPort && hasAddr) {
    return { action: 'noop', reason: 'already-configured', nextArgs: cleanArgs };
  }
  const additions = [];
  if (!hasPort) additions.push('--remote-debugging-port=0');
  if (!hasAddr) additions.push('--remote-debugging-address=127.0.0.1');
  const nextArgs = [cleanArgs, ...additions].filter(Boolean).join(' ');
  return { action: 'patch', reason: 'append-missing-flags', nextArgs };
}

export function patchWindowsShortcutsSafe({ home = homedir(), env = process.env } = {}) {
  if (process.platform !== 'win32') return { patched: [], skipped: [] };
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const candidates = [
    join(home, 'Desktop', 'Antigravity.lnk'),
    join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity', 'Antigravity.lnk'),
    join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'Antigravity.lnk')
  ].filter(p => existsSync(p));

  const patched = [];
  const skipped = [];
  for (const lnk of candidates) {
    try {
      const inspectScript = `$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut(${psSingleQuote(lnk)}); [PSCustomObject]@{ target = $s.TargetPath; args = $s.Arguments } | ConvertTo-Json -Compress`;
      const raw = execFileSync('powershell', ['-NoProfile', '-Command', inspectScript], { encoding: 'utf8', timeout: 5000 }).trim();
      const parsed = JSON.parse(raw);
      const plan = planWindowsShortcutPatch({ targetPath: parsed.target, args: parsed.args });
      if (plan.action === 'patch') {
        const updateScript = `$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut(${psSingleQuote(lnk)}); $s.Arguments = ${psSingleQuote(plan.nextArgs)}; $s.Save()`;
        execFileSync('powershell', ['-NoProfile', '-Command', updateScript], { encoding: 'utf8', timeout: 5000 });
        patched.push(lnk);
      } else {
        skipped.push({ path: lnk, reason: plan.reason });
      }
    } catch (err) {
      skipped.push({ path: lnk, reason: err?.message || 'error' });
    }
  }
  return { patched, skipped };
}

export function updateConfigPlugins(configPath, updater) {
  let config = {};
  if (existsSync(configPath)) {
    try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
    catch { config = {}; }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
  if (!config.plugins || typeof config.plugins !== 'object' || Array.isArray(config.plugins)) {
    config.plugins = {};
  }
  updater(config.plugins, config);
  atomicWriteJson(configPath, config);
  return config;
}

export function installPlugin({
  source,
  home,
  env = process.env,
  replacePowertools = false,
  configureShortcuts = true
} = {}) {
  const srcRoot = resolve(source);
  const pkg = JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf8'));
  const paths = pluginPaths({ home, env });

  mkdirSync(paths.pluginsDir, { recursive: true });
  mkdirSync(paths.data, { recursive: true });
  mkdirSync(paths.installed, { recursive: true });

  // Overwrite files in-place so upgrading while Antigravity's sidecar is running
  // (holding a CWD lock on sidecars/telemetry on Windows) does not fail with EPERM/EBUSY.
  const keepSet = new Set(COPY_ITEMS);
  for (const entry of readdirSync(paths.installed)) {
    if (keepSet.has(entry)) continue;
    try { rmSync(join(paths.installed, entry), { recursive: true, force: true }); } catch {}
  }

  for (const item of COPY_ITEMS) {
    const from = join(srcRoot, item);
    if (existsSync(from)) {
      cpSync(from, join(paths.installed, item), { recursive: true, force: true });
    }
  }

  // Migrate matching user preferences from agy-powertools on first replacement install.
  let migratedSettings = false;
  const targetSettingsPath = join(paths.data, 'settings.json');
  const upstreamSettingsPath = join(paths.appData, 'plugin_data', 'agy-powertools', 'settings.json');
  if (replacePowertools && !existsSync(targetSettingsPath) && existsSync(upstreamSettingsPath)) {
    try {
      const upstreamRaw = JSON.parse(readFileSync(upstreamSettingsPath, 'utf8'));
      const clean = sanitizeSettingsPatch(upstreamRaw);
      if (Object.keys(clean).length) {
        atomicWriteJson(targetSettingsPath, { ...DEFAULT_SETTINGS, ...clean });
        migratedSettings = true;
      }
    } catch {}
  }

  updateConfigPlugins(paths.config, plugins => {
    plugins[PLUGIN_ID] = { enabled: true };
    if (replacePowertools) {
      plugins['agy-powertools'] = { ...(plugins['agy-powertools'] || {}), enabled: false };
    }
  });

  const shortcuts = configureShortcuts ? patchWindowsShortcutsSafe({ home: paths.home, env }) : { patched: [], skipped: [] };

  return {
    ok: true,
    pluginId: PLUGIN_ID,
    version: pkg.version,
    installedDir: paths.installed,
    dataDir: paths.data,
    configPath: paths.config,
    replacedPowertools: Boolean(replacePowertools),
    migratedSettings,
    shortcuts
  };
}

export function uninstallPlugin({ home, env = process.env, removeData = false } = {}) {
  const paths = pluginPaths({ home, env });
  if (existsSync(paths.installed)) {
    rmSync(paths.installed, { recursive: true, force: true });
  }
  if (removeData && existsSync(paths.data)) {
    rmSync(paths.data, { recursive: true, force: true });
  }
  if (existsSync(paths.config)) {
    updateConfigPlugins(paths.config, plugins => {
      delete plugins[PLUGIN_ID];
    });
  }
  return {
    ok: true,
    pluginId: PLUGIN_ID,
    removedDir: paths.installed,
    removedData: Boolean(removeData)
  };
}
