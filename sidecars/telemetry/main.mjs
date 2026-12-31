import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startCdpHost } from '../../lib/cdp-host.mjs';
import { manualLaunchCommand } from '../../lib/launcher.mjs';
import { pluginPaths } from '../../lib/paths.mjs';
import { createSettingsStore } from '../../lib/settings.mjs';
import { startSidecarWebUi } from '../../lib/sidecar-ui.mjs';

const PLUGIN_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = p => {
    let resolved = p;
    try { resolved = realpathSync(p); } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

export async function startTelemetrySidecar() {
  const paths = pluginPaths();
  const settings = createSettingsStore(paths.data);

  const stopHost = startCdpHost({
    settings,
    appDataDir: paths.appData,
    onStatus: msg => console.log(`[${new Date().toISOString()}] [agy-quota-telemetry] ${msg}`)
  });

  const closeWebUi = await startSidecarWebUi({
    version: PLUGIN_VERSION,
    getStatus: async () => ({
      ...stopHost.health(),
      settings: settings.get(),
      manualCommand: manualLaunchCommand({ home: paths.home })
    }),
    onSetSettings: patch => settings.set(patch)
  }).catch(() => async () => {});

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await stopHost();
      await closeWebUi();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { stopHost, closeWebUi, settings, shutdown };
}

if (isDirectRun) {
  void startTelemetrySidecar();
}
