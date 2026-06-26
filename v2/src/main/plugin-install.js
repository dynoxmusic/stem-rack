// Install / remove Stem Rack Connect VST3 from the app bundle (macOS + Windows).

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PLUGIN_VST3_NAME = 'Stem Rack Connect.vst3';
const LEGACY_VST3 = [
  'Stem Rack Bridge.vst3',
  'StemRack Connect.vst3',
  'StemRack Bridge.vst3',
];
const LEGACY_AU = [
  'Stem Rack Connect.component',
  'Stem Rack Bridge.component',
  'StemRack Connect.component',
  'StemRack Bridge.component',
];

function isMac() { return process.platform === 'darwin'; }
function isWin() { return process.platform === 'win32'; }

function bundledVst3Path(resourcesPath) {
  if (!resourcesPath) return null;
  const p = path.join(resourcesPath, PLUGIN_VST3_NAME);
  return fs.existsSync(p) ? p : null;
}

function standardVst3DirsMac() {
  const home = process.env.HOME || '';
  return [
    path.join(home, 'Library/Audio/Plug-Ins/VST3'),
    '/Library/Audio/Plug-Ins/VST3',
  ];
}

function discoverFlVst3DirsMac() {
  const flRoot = path.join(process.env.HOME || '', 'Library/Application Support/Image-Line');
  if (!fs.existsSync(flRoot)) return [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (ent.name === 'VST3') out.push(full);
      else walk(full, depth + 1);
    }
  };
  walk(flRoot, 0);
  return out;
}

function standardVst3DirsWin() {
  const dirs = [];
  const common = process.env.COMMONPROGRAMFILES;
  if (common) dirs.push(path.join(common, 'VST3'));
  const pf = process.env.ProgramFiles;
  if (pf) dirs.push(path.join(pf, 'Common Files', 'VST3'));
  const local = process.env.LOCALAPPDATA;
  if (local) dirs.push(path.join(local, 'Programs', 'Common', 'VST3'));
  return dirs;
}

function discoverFlVst3DirsWin() {
  const roots = [];
  const profile = process.env.USERPROFILE || '';
  if (profile) roots.push(path.join(profile, 'Documents', 'Image-Line'));
  const pf = process.env.ProgramFiles;
  if (pf) roots.push(path.join(pf, 'Image-Line'));
  const pf86 = process.env['ProgramFiles(x86)'];
  if (pf86) roots.push(path.join(pf86, 'Image-Line'));

  const out = [];
  const walk = (dir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (ent.name === 'VST3') out.push(full);
      else walk(full, depth + 1);
    }
  };
  for (const root of roots) {
    if (fs.existsSync(root)) walk(root, 0);
  }
  return out;
}

function allInstallDirs() {
  const seen = new Set();
  const dirs = [];
  const candidates = isMac()
    ? [...standardVst3DirsMac(), ...discoverFlVst3DirsMac()]
    : isWin()
      ? [...standardVst3DirsWin(), ...discoverFlVst3DirsWin()]
      : [];
  for (const d of candidates) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    dirs.push(d);
  }
  return dirs.filter((d) => !d.startsWith('/Library/'));
}

function rmrf(target) {
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

function copyDir(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.cpSync) fs.cpSync(src, dst, { recursive: true });
  else if (isMac()) execFileSync('cp', ['-R', src, dst], { stdio: 'ignore' });
  else throw new Error('fs.cpSync unavailable');
}

function removeLegacyPlugins() {
  const removed = [];
  if (isMac()) {
    for (const root of [
      path.join(process.env.HOME || '', 'Library/Audio/Plug-Ins/Components'),
      '/Library/Audio/Plug-Ins/Components',
    ]) {
      for (const name of LEGACY_AU) {
        const p = path.join(root, name);
        if (rmrf(p)) removed.push(p);
      }
    }
    try {
      execFileSync('killall', ['-9', 'audiounitsd', 'AudioComponentRegistrar'], { stdio: 'ignore' });
    } catch (_) {}
  }
  const vstRoots = isMac()
    ? [...standardVst3DirsMac(), ...discoverFlVst3DirsMac(), '/Library/Audio/Plug-Ins/VST3']
    : [...standardVst3DirsWin(), ...discoverFlVst3DirsWin()];
  for (const dir of vstRoots) {
    for (const name of [PLUGIN_VST3_NAME, ...LEGACY_VST3]) {
      const p = path.join(dir, name);
      if (rmrf(p)) removed.push(p);
    }
  }
  return { removed };
}

function readPluginVersion(vst3Path) {
  if (!vst3Path) return null;
  const moduleInfo = path.join(vst3Path, 'Contents', 'Resources', 'moduleinfo.json');
  if (fs.existsSync(moduleInfo)) {
    try {
      const data = JSON.parse(fs.readFileSync(moduleInfo, 'utf8'));
      return data.Version || data.version || null;
    } catch (_) { /* fall through */ }
  }
  if (!isMac()) return null;
  const plist = path.join(vst3Path, 'Contents/Info.plist');
  if (!fs.existsSync(plist)) return null;
  try {
    return execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', plist], { encoding: 'utf8' }).trim();
  } catch (_) {
    return null;
  }
}

function installConnectFromBundle(resourcesPath) {
  if (!isMac() && !isWin()) return { ok: false, error: 'Unsupported platform' };
  const src = bundledVst3Path(resourcesPath);
  if (!src) return { ok: false, error: 'Bundled VST3 not found in app resources' };

  removeLegacyPlugins();
  const installed = [];
  const errors = [];
  for (const dir of allInstallDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const dst = path.join(dir, PLUGIN_VST3_NAME);
      rmrf(dst);
      copyDir(src, dst);
      installed.push(dst);
    } catch (err) {
      errors.push(`${dir}: ${err.message}`);
    }
  }
  if (!installed.length) {
    return {
      ok: false,
      error: isWin()
        ? 'Could not install Connect VST3 — try running Stem Rack once as administrator, or copy Stem Rack Connect.vst3 from the install folder to your DAW VST3 path.'
        : 'Could not install Connect VST3 to any plugin folder.',
      errors,
    };
  }
  return { ok: true, installed, version: readPluginVersion(installed[0]) };
}

function isConnectInstalled() {
  if (isMac()) {
    const home = path.join(process.env.HOME || '', 'Library/Audio/Plug-Ins/VST3', PLUGIN_VST3_NAME);
    return fs.existsSync(home);
  }
  if (isWin()) {
    for (const dir of allInstallDirs()) {
      if (fs.existsSync(path.join(dir, PLUGIN_VST3_NAME))) return true;
    }
  }
  return false;
}

module.exports = {
  PLUGIN_VST3_NAME,
  bundledVst3Path,
  installConnectFromBundle,
  removeLegacyPlugins,
  isConnectInstalled,
  readPluginVersion,
  allInstallDirs,
};
