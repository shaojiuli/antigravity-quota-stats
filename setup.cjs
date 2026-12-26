#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_ID = 'antigravity-quota-stats';
const SIDECAR_ID = 'quota-stats';
const REPO_ROOT = __dirname;
const CONFIG_DIR = process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
const PLUGIN_DEST_DIR = path.join(CONFIG_DIR, 'plugins', PLUGIN_ID);
const SIDECAR_DEST_DIR = path.join(PLUGIN_DEST_DIR, 'sidecars', SIDECAR_ID);

function copyIfExists(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function checkStatus() {
  const manifestPath = path.join(PLUGIN_DEST_DIR, 'plugin.json');
  const sidecarPath = path.join(SIDECAR_DEST_DIR, 'sidecar.json');
  const serverPath = path.join(SIDECAR_DEST_DIR, 'server.cjs');
  const uiPath = path.join(SIDECAR_DEST_DIR, 'ui.html');
  const historyPath = path.join(PLUGIN_DEST_DIR, 'quota_history.json');
  return {
    platform: process.platform,
    configDir: CONFIG_DIR,
    pluginDir: PLUGIN_DEST_DIR,
    pluginInstalled: fs.existsSync(manifestPath),
    sidecarInstalled: fs.existsSync(sidecarPath) && fs.existsSync(serverPath) && fs.existsSync(uiPath),
    hasHistory: fs.existsSync(historyPath)
  };
}

function install(args) {
  const pinToolbar = args.includes('--pin-toolbar');
  fs.mkdirSync(SIDECAR_DEST_DIR, { recursive: true });

  copyIfExists(path.join(REPO_ROOT, 'plugin.json'), path.join(PLUGIN_DEST_DIR, 'plugin.json'));
  copyIfExists(path.join(REPO_ROOT, 'README.md'), path.join(PLUGIN_DEST_DIR, 'README.md'));
  copyIfExists(path.join(REPO_ROOT, 'LICENSE'), path.join(PLUGIN_DEST_DIR, 'LICENSE'));
  copyIfExists(
    path.join(REPO_ROOT, 'sidecars', SIDECAR_ID, 'server.cjs'),
    path.join(SIDECAR_DEST_DIR, 'server.cjs')
  );
  copyIfExists(
    path.join(REPO_ROOT, 'sidecars', SIDECAR_ID, 'ui.html'),
    path.join(SIDECAR_DEST_DIR, 'ui.html')
  );

  // Write sidecar.json with resolved absolute node binary path (avoids PATH issues on GUI launch)
  const srcSidecarPath = path.join(REPO_ROOT, 'sidecars', SIDECAR_ID, 'sidecar.json');
  const destSidecarPath = path.join(SIDECAR_DEST_DIR, 'sidecar.json');
  const sidecarCfg = JSON.parse(fs.readFileSync(srcSidecarPath, 'utf8'));
  sidecarCfg.command = process.execPath.replace(/\\/g, '/');

  // Preserve existing show_in_toolbar preference unless --pin-toolbar is passed
  let keepPinned = pinToolbar;
  if (!keepPinned && fs.existsSync(destSidecarPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(destSidecarPath, 'utf8'));
      keepPinned = Boolean(prev?.ui_config?.views?.[0]?.show_in_toolbar);
    } catch {}
  }
  if (keepPinned && sidecarCfg?.ui_config?.views?.[0]) {
    sidecarCfg.ui_config.views[0].show_in_toolbar = true;
  }
  fs.writeFileSync(destSidecarPath, JSON.stringify(sidecarCfg, null, 2) + '\n', 'utf8');

  console.log(`[${PLUGIN_ID}] Installed successfully: ${PLUGIN_DEST_DIR}`);
  console.log(`  Node binary: ${sidecarCfg.command}`);
  console.log(`  Sidecar pill: [额度用量统计](sidecar://${PLUGIN_ID}/${SIDECAR_ID}/ui.html)`);
  console.log('  No app.asar modification needed — survives Antigravity client updates automatically.');
}

function uninstall() {
  if (!fs.existsSync(PLUGIN_DEST_DIR)) {
    console.log(`[${PLUGIN_ID}] Not installed: ${PLUGIN_DEST_DIR}`);
    return;
  }
  fs.rmSync(PLUGIN_DEST_DIR, { recursive: true, force: true });
  console.log(`[${PLUGIN_ID}] Removed: ${PLUGIN_DEST_DIR}`);
  console.log('  Restart or reload Antigravity to unload the sidecar.');
}

const args = process.argv.slice(2);
if (args.includes('--check')) {
  console.log(JSON.stringify(checkStatus(), null, 2));
} else if (args.includes('--uninstall')) {
  uninstall();
} else {
  install(args);
}
