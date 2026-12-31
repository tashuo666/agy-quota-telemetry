import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../lib/launcher.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
try {
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error('Node.js 22.13 or higher is required');
  }
  const args = process.argv.slice(2);
  const homeIndex = args.indexOf('--home');
  let customHome;
  if (homeIndex >= 0) {
    customHome = args[homeIndex + 1];
    if (!customHome || customHome.startsWith('--')) {
      throw new Error('--home requires a directory path');
    }
  }
  const result = installPlugin({
    source: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    home: customHome,
    replacePowertools: args.includes('--replace-powertools'),
    configureShortcuts: !args.includes('--no-shortcuts')
  });

  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Installed ${result.pluginId} v${result.version}`);
    console.log(`  Plugin dir: ${result.installedDir}`);
    console.log(`  Config:     ${result.configPath}`);
    if (result.replacedPowertools) {
      console.log('  Replaced:   agy-powertools disabled in config.json');
    }
    if (result.shortcuts.patched.length) {
      console.log(`  Shortcuts patched: ${result.shortcuts.patched.join(', ')}`);
    }
    if (result.shortcuts.skipped.length) {
      console.log(`  Shortcuts preserved: ${result.shortcuts.skipped.map(s => `${s.path} (${s.reason})`).join(', ')}`);
    }
    console.log('Restart Antigravity (or reopen window) to activate the lightweight sidecar.');
  }
} catch (error) {
  console.error(`Install failed: ${error.message}`);
  process.exitCode = 1;
}
