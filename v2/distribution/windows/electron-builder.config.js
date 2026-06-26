const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const shared = require('../electron-builder.files.json');
const betaPackWin = path.join(__dirname, 'resources/Beta.stemrack');
const betaPackMac = path.join(__dirname, '../macos/resources/Beta.stemrack');
const vst3 = path.join(
  ROOT,
  'bridge-plugin/build/StemRackConnect_artefacts/Release/VST3/Stem Rack Connect.vst3',
);

/** @type {import('electron-builder').Configuration} */
const config = {
  appId: 'com.stemrack.app',
  productName: 'Stem Rack',
  copyright: 'Copyright © Stem Rack',
  directories: {
    output: 'distribution/windows/output',
    buildResources: 'distribution/windows/build-resources',
  },
  asarUnpack: shared.asarUnpack,
  files: shared.files,
  extraResources: [
    {
      from: vst3,
      to: 'Stem Rack Connect.vst3',
    },
    {
      from: path.join(__dirname, 'uninstall-plugin.bat'),
      to: 'uninstall-plugin.bat',
    },
  ],
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    artifactName: 'StemRack-${version}-Windows-${arch}.${ext}',
    signAndEditExecutable: false,
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    allowElevation: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Stem Rack',
    uninstallDisplayName: 'Stem Rack',
    include: 'distribution/windows/build-resources/installer.nsh',
    deleteAppDataOnUninstall: false,
  },
};

const betaPack = fs.existsSync(betaPackWin) ? betaPackWin : betaPackMac;
if (fs.existsSync(betaPack)) {
  config.extraResources.unshift({
    from: betaPack,
    to: 'Beta.stemrack',
  });
} else {
  console.warn('[electron-builder] No Beta.stemrack — installer will ship without bundled library.');
}

const updateChannel = path.join(__dirname, 'update-channel.json');
if (fs.existsSync(updateChannel)) {
  config.extraResources.push({
    from: updateChannel,
    to: 'update-channel.json',
  });
} else {
  console.warn('[electron-builder] No update-channel.json — in-app updates disabled until you add one.');
}

if (!fs.existsSync(vst3)) {
  console.warn('[electron-builder] WARNING: Windows VST3 not built yet — run build.ps1 on Windows first.');
}

module.exports = config;
