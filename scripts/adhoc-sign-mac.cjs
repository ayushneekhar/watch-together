const { execFileSync } = require('node:child_process');
const path = require('node:path');

/**
 * electron-builder afterPack hook:
 * On macOS without an Apple Developer ID certificate, ad-hoc deep-sign the .app
 * bundle (including the bundled mpv.app inside Resources) so Apple Silicon macOS
 * never flags the bundle as corrupted/damaged.
 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  console.log(`[afterPack] Ad-hoc signing ${appPath} ...`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  });
};
