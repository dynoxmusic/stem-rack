const fs = require('fs');
const path = require('path');

const betaPack = path.join(__dirname, 'distribution/macos/resources/Beta.stemrack');
const vst3 = path.join(
  __dirname,
  'bridge-plugin/build/StemRackConnect_artefacts/Release/VST3/Stem Rack Connect.vst3',
);

/** @type {import('electron-builder').Configuration} */
const config = {
  appId: 'com.stemrack.app',
  productName: 'Stem Rack',
  copyright: 'Copyright © Stem Rack',
  directories: {
    output: 'distribution/macos/output',
    buildResources: 'distribution/macos/build-resources',
  },
  asarUnpack: [
    '**/*.node',
    '**/node_modules/better-sqlite3/**',
    '**/node_modules/ffmpeg-static/**',
    '**/src/main/render-worker.js',
  ],
  // Only ship runtime code — never bundle installers, plugin build trees, or dev artifacts.
  files: [
    'src/**/*',
    'package.json',
    'native/rubberband/build/**/*',
    '!distribution{,/**}',
    '!bridge-plugin{,/**}',
    '!scripts{,/**}',
    '!docs{,/**}',
    '!seed{,/**}',
    '!.tmp-*{,/**}',
    '!**/*.pkg',
    '!**/*.zip',
    '!**/native/rubberband/vendor{,/**}',
  ],
  extraResources: [
    {
      from: vst3,
      to: 'Stem Rack Connect.vst3',
    },
  ],
  mac: {
    category: 'public.app-category.music',
    target: [{ target: 'dir', arch: ['arm64'] }],
    artifactName: '${productName}-${version}-${arch}.${ext}',
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: 'distribution/macos/build-resources/entitlements.mac.plist',
    entitlementsInherit: 'distribution/macos/build-resources/entitlements.mac.plist',
    extendInfo: {
      CFBundleDisplayName: 'Stem Rack',
      CFBundleName: 'Stem Rack',
    },
  },
};

if (fs.existsSync(betaPack)) {
  config.extraResources.unshift({
    from: betaPack,
    to: 'Beta.stemrack',
  });
} else {
  console.warn('[electron-builder] No Beta.stemrack — installer will ship without bundled library.');
}

const updateChannel = path.join(__dirname, 'distribution/macos/update-channel.json');
if (fs.existsSync(updateChannel)) {
  config.extraResources.push({
    from: updateChannel,
    to: 'update-channel.json',
  });
} else {
  console.warn('[electron-builder] No update-channel.json — in-app updates disabled until you add one (see update-channel.example.json).');
}

module.exports = config;
