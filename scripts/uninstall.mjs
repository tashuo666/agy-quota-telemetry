import { uninstallPlugin } from '../lib/launcher.mjs';

try {
  const args = process.argv.slice(2);
  const homeIndex = args.indexOf('--home');
  let customHome;
  if (homeIndex >= 0) {
    customHome = args[homeIndex + 1];
    if (!customHome || customHome.startsWith('--')) {
      throw new Error('--home requires a directory path');
    }
  }
  const result = uninstallPlugin({
    home: customHome,
    removeData: args.includes('--remove-data')
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Uninstalled ${result.pluginId}`);
    console.log(`  Removed: ${result.removedDir}`);
  }
} catch (error) {
  console.error(`Uninstall failed: ${error.message}`);
  process.exitCode = 1;
}
