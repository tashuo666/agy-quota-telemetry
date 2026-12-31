import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

export const PLUGIN_ID = 'agy-quota-telemetry';

export function antigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir()
} = {}) {
  if (env.ANTIGRAVITY_USER_DATA_DIR) return env.ANTIGRAVITY_USER_DATA_DIR;
  const pathMod = platform === 'win32' ? win32 : posix;
  if (platform === 'win32') {
    return pathMod.join(env.APPDATA || pathMod.join(home, 'AppData', 'Roaming'), 'Antigravity');
  }
  if (platform === 'darwin') {
    return pathMod.join(home, 'Library', 'Application Support', 'Antigravity');
  }
  return pathMod.join(env.XDG_CONFIG_HOME || pathMod.join(home, '.config'), 'Antigravity');
}

export function devToolsPortFile(options = {}) {
  const env = options.env || process.env;
  if (options.portFile) return options.portFile;
  if (env.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  if (env.AGY_BROWSER_ACTIVE_PORT_FILE) return env.AGY_BROWSER_ACTIVE_PORT_FILE;
  const pathMod = (options.platform === 'win32' || (!options.platform && process.platform === 'win32'))
    ? win32
    : posix;
  return pathMod.join(antigravityUserDataDir(options), 'DevToolsActivePort');
}

export function getAppDataDir({ env = process.env, home } = {}) {
  if (home !== undefined) return join(home, '.gemini', 'antigravity');
  return env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
}

export function pluginPaths({ home, env = process.env } = {}) {
  const resolvedHome = home !== undefined ? home : homedir();
  const appData = getAppDataDir({ env, home });
  const geminiConfig = join(resolvedHome, '.gemini', 'config');
  return {
    home: resolvedHome,
    appData,
    config: join(geminiConfig, 'config.json'),
    pluginsDir: join(geminiConfig, 'plugins'),
    installed: join(geminiConfig, 'plugins', PLUGIN_ID),
    data: join(appData, 'plugin_data', PLUGIN_ID)
  };
}
