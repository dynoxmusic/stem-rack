// User settings — username (sound author) + UI theme mood. Persisted in userData/settings.json.

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  username: '',
  theme: 'default',
  surface: 'matte',
  darkMode: true,
  bgMotion: false,
  bgLiquid: false,
  bgSpaceParticles: false,
  bgSpaceDots: false,
  bgNebulaAurora: true,
  bgNebulaDots: true,
  exportCacheMaxMb: 1024,
  playlistSync: false,
  previewVolume: 1,
  bundledSeedPurged: false,
  betaPackImported: false,
  settingsVersion: 20,
};
const VALID_THEMES = new Set(['default', 'citrine', 'carnelian', 'jade', 'amethyst', 'azurite', 'garnet', 'fluorite', 'forge', 'opal']);
const VALID_SURFACES = new Set(['glass', 'matte', 'studio', 'space', 'nebula']);
const THEME_MIGRATE = {
  aurora: 'citrine',
  labradorite: 'citrine',
  sunset: 'carnelian',
  forest: 'jade',
  lavender: 'amethyst',
  blood: 'garnet',
  rift: 'fluorite',
  ocean: 'azurite',
  midnight: 'azurite',
  ember: 'default',
  studio: 'forge',
  rainbow: 'opal',
  flstudio: 'opal',
};
const SURFACE_MIGRATE = { portal: 'space', stitch: 'nebula' };
let settingsPath = null;
let cache = { ...DEFAULTS };

function migrateSurfaceFxKeys(parsed) {
  let dirty = false;
  if (parsed.bgPortalParticles !== undefined && parsed.bgSpaceParticles === undefined) {
    cache.bgSpaceParticles = parsed.bgPortalParticles;
    dirty = true;
  }
  if (parsed.bgPortalDots !== undefined && parsed.bgSpaceDots === undefined) {
    cache.bgSpaceDots = parsed.bgPortalDots;
    dirty = true;
  }
  if (parsed.bgStitchAurora !== undefined && parsed.bgNebulaAurora === undefined) {
    cache.bgNebulaAurora = parsed.bgStitchAurora;
    dirty = true;
  }
  if (parsed.bgStitchDots !== undefined && parsed.bgNebulaDots === undefined) {
    cache.bgNebulaDots = parsed.bgStitchDots;
    dirty = true;
  }
  delete cache.bgPortalParticles;
  delete cache.bgPortalDots;
  delete cache.bgStitchAurora;
  delete cache.bgStitchDots;
  return dirty;
}

function init(userDataDir) {
  settingsPath = path.join(userDataDir, 'settings.json');
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      cache = { ...DEFAULTS, ...parsed };
      let dirty = false;
      if (parsed.bgMotion === undefined) { cache.bgMotion = false; dirty = true; }
      if (parsed.bgLiquid === undefined) { cache.bgLiquid = false; dirty = true; }
      if (parsed.bgSpaceParticles === undefined && parsed.bgPortalParticles === undefined) {
        cache.bgSpaceParticles = false;
        dirty = true;
      }
      if (parsed.bgSpaceDots === undefined && parsed.bgPortalDots === undefined) {
        cache.bgSpaceDots = false;
        dirty = true;
      }
      if (parsed.bgNebulaAurora === undefined && parsed.bgStitchAurora === undefined) {
        cache.bgNebulaAurora = true;
        dirty = true;
      }
      if (parsed.bgNebulaDots === undefined && parsed.bgStitchDots === undefined) {
        cache.bgNebulaDots = true;
        dirty = true;
      }
      if (migrateSurfaceFxKeys(parsed)) dirty = true;
      if (parsed.exportCacheMaxMb === undefined) { cache.exportCacheMaxMb = 1024; dirty = true; }
      if (parsed.playlistSync === undefined) { cache.playlistSync = false; dirty = true; }
      if (parsed.previewVolume === undefined) { cache.previewVolume = 1; dirty = true; }
      else {
        const pv = Number(parsed.previewVolume);
        cache.previewVolume = Number.isFinite(pv) ? Math.max(0, Math.min(1, pv)) : 1;
        if (cache.previewVolume !== parsed.previewVolume) dirty = true;
      }
      if (parsed.bundledSeedPurged === undefined) { cache.bundledSeedPurged = false; dirty = true; }
      if (parsed.surface === undefined) { cache.surface = 'matte'; dirty = true; }
      else if (parsed.surface === 'soft' || parsed.surface === 'crisp' || parsed.surface === 'glossy') {
        cache.surface = 'glass'; dirty = true;
      } else if (SURFACE_MIGRATE[parsed.surface]) {
        cache.surface = SURFACE_MIGRATE[parsed.surface];
        dirty = true;
      } else if (!VALID_SURFACES.has(parsed.surface)) {
        cache.surface = 'matte'; dirty = true;
      }
      if (parsed.theme === 'studio') {
        cache.theme = 'forge';
        if (!parsed.surface || parsed.surface === 'glossy' || parsed.surface === 'glass') cache.surface = 'studio';
        dirty = true;
      }
      if (THEME_MIGRATE[cache.theme]) {
        cache.theme = THEME_MIGRATE[cache.theme];
        dirty = true;
      }
      if (!VALID_THEMES.has(cache.theme)) {
        cache.theme = 'default';
        dirty = true;
      }
      if (!parsed.settingsVersion || parsed.settingsVersion < DEFAULTS.settingsVersion) {
        cache.settingsVersion = DEFAULTS.settingsVersion;
        dirty = true;
      }
      if (dirty) fs.writeFileSync(settingsPath, JSON.stringify(cache, null, 2));
    } catch (e) {
      console.warn('[settings] Could not read settings.json:', e.message);
    }
  }
  return get();
}

function get() { return { ...cache }; }

function set(partial) {
  cache = { ...cache, ...partial };
  if (settingsPath) fs.writeFileSync(settingsPath, JSON.stringify(cache, null, 2));
  return get();
}

function getUsername() { return (cache.username || '').trim(); }

module.exports = { init, get, set, getUsername };
