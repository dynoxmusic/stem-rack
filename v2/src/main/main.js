const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const db = require('./db');
const files = require('./files');
const settings = require('./settings');
const { stretchSeamless, cancelStretchPipeline } = require('./stretch');
const { purgeLegacyBundledContent } = require('./seed');
const { exportFolder, importPack, PACK_EXT, LEGACY_PACK_EXT } = require('./pack');
const { importBundledBetaPackIfNeeded } = require('./beta-pack');
const { installConnectFromBundle, isConnectInstalled } = require('./plugin-install');
const updater = require('./updater');
const { cropAnimatedGif } = require('./gif-cover');
const stemCutter = require('./stem-cutter');
const exportCache = require('./export-cache');
const keyDetect = require('./key-detect');
const dragIcon = require('./drag-icon');
const { getBridgeServer } = require('./bridge/server');
const { PreviewStream } = require('./bridge/preview-stream');
const pkg = require('../../package.json');

function getDragIconAssets() {
  const { nativeImage } = require('electron');
  return dragIcon.getDragIcon(app.getPath('userData'), nativeImage);
}

function needsStretchExport(timeRatio, pitchScale, rubberband) {
  if (!rubberband) return false;
  const tr = Number(timeRatio) || 1;
  const ps = Number(pitchScale) || 1;
  return Math.abs(tr - 1) >= 1e-3 || Math.abs(ps - 1) >= 1e-4;
}

let win = null;
let bridge = null;
let previewStream = null;
let packagedResourcesPath = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0f1115',
    title: 'Stem Rack',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    if (bridge) win.webContents.send('bridge:state', bridge.getPublicState());
  });
}

function foldersWithUrls() {
  return db.listFolders().map((f) => ({
    ...f,
    is_favorite: !!f.is_favorite,
    cover_url: f.cover_image_path && fs.existsSync(f.cover_image_path)
      ? pathToFileURL(f.cover_image_path).href
      : null,
  }));
}

const DELETED_SOUND_RETENTION_MS = 24 * 60 * 60 * 1000;
const DELETED_SOUND_PURGE_INTERVAL_MS = 60 * 60 * 1000;

function purgeExpiredDeletedSounds() {
  const expired = db.listSoundsDeletedBefore(Date.now() - DELETED_SOUND_RETENTION_MS);
  for (const row of expired) {
    if (row.file_path) files.deleteLibraryFile(row.file_path);
    exportCache.invalidateSound(row.id);
    db.hardDeleteSound(row.id);
  }
  if (expired.length) console.log(`[purge] permanently removed ${expired.length} deleted sound(s)`);
}

app.whenReady().then(() => {
  app.setName('Stem Rack');
  const userData = app.getPath('userData');
  db.init(userData);
  files.init(userData);
  settings.init(userData);
  const s0 = settings.get();
  exportCache.init(userData, {
    maxBytesMb: s0.exportCacheMaxMb || 1024,
  });
  if (!s0.bundledSeedPurged) {
    const purged = purgeLegacyBundledContent(db, files, exportCache);
    if (purged.sounds || purged.folders) {
      console.log(`[library] Removed bundled seed content: ${purged.sounds} sound(s), ${purged.folders} folder(s)`);
    }
    settings.set({ bundledSeedPurged: true });
  }

  const resourcesPath = app.isPackaged ? process.resourcesPath : null;
  packagedResourcesPath = resourcesPath;
  const betaResult = importBundledBetaPackIfNeeded({ resourcesPath, db, files, settings });
  if (betaResult.ok) {
    console.log(`[beta-pack] Ready with ${betaResult.imported} sounds in "${betaResult.folderName}"`);
  }

  if (app.isPackaged && !isConnectInstalled()) {
    const plug = installConnectFromBundle(resourcesPath);
    if (plug.ok) {
      console.log(`[plugin] Installed Connect v${plug.version || '?'} to ${plug.installed.length} location(s)`);
    } else {
      console.warn('[plugin] Connect install:', plug.error);
    }
  }

  try { getDragIconAssets(); } catch (e) { console.warn('[drag-icon]', e.message); }
  registerIpc();
  bridge = getBridgeServer({ appVersion: pkg.version });
  bridge.start();
  previewStream = new PreviewStream(
    (obj) => bridge?.sendJson(obj),
    (buf) => bridge?.sendBinary(buf),
  );
  bridge.on('state', (st) => {
    if (!st.pluginConnected) previewStream?.stop();
    else previewStream?.updateTransport(st);
    if (win && !win.isDestroyed()) win.webContents.send('bridge:state', st);
  });
  createWindow();
  if (app.isPackaged) scheduleBackgroundUpdateCheck(resourcesPath);
  purgeExpiredDeletedSounds();
  setInterval(purgeExpiredDeletedSounds, DELETED_SOUND_PURGE_INTERVAL_MS);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  previewStream?.stop();
  if (bridge) bridge.stop();
});

function rubberbandBuilt() {
  const base = path.join(__dirname, '..', '..', 'native', 'rubberband', 'build');
  return ['Release', 'Debug'].some((d) => fs.existsSync(path.join(base, d, 'rubberband.node')));
}

function scheduleBackgroundUpdateCheck(resourcesPath) {
  setTimeout(async () => {
    try {
      const s = settings.get();
      const now = Date.now();
      if (s.lastUpdateCheckAt && now - s.lastUpdateCheckAt < 6 * 60 * 60 * 1000) return;
      settings.set({ lastUpdateCheckAt: now });
      const r = await updater.checkForUpdates(pkg.version, resourcesPath);
      if (r.status === 'available' && win && !win.isDestroyed()) {
        win.webContents.send('updater:available', r);
      }
    } catch (e) {
      console.warn('[updater] background check:', e.message);
    }
  }, 5000);
}

function registerIpc() {
  ipcMain.handle('engine:status', () => ({ rubberband: rubberbandBuilt(), persistent: db.isPersistent() }));

  ipcMain.handle('bridge:state', () => bridge?.getPublicState() || { connected: false, listening: false });
  ipcMain.handle('bridge:setStandalone', (_e, on) => {
    bridge?.setStandaloneOverride(!!on);
    return bridge?.getPublicState() || { connected: false, listening: false };
  });
  ipcMain.handle('bridge:previewStart', (_e, payload) => {
    if (!bridge?.getPublicState().pluginConnected) return { ok: false };
    return previewStream?.start(payload) || { ok: false };
  });
  ipcMain.handle('bridge:previewStop', (_e, { id } = {}) => {
    previewStream?.stop(id);
    return { ok: true };
  });

  ipcMain.handle('settings:get', () => settings.get());
  ipcMain.handle('settings:set', (_e, partial) => {
    const next = settings.set(partial);
    if (partial.exportCacheMaxMb != null) {
      exportCache.setLimits({ maxBytesMb: next.exportCacheMaxMb });
    }
    return next;
  });

  ipcMain.handle('updater:info', () => updater.getInfo(pkg.version, packagedResourcesPath));
  ipcMain.handle('updater:check', async () => {
    try {
      return await updater.checkForUpdates(pkg.version, packagedResourcesPath);
    } catch (e) {
      return { ok: false, status: 'error', message: e.message, currentVersion: pkg.version };
    }
  });
  ipcMain.handle('updater:download', async (_e, pkgUrl) => {
    try {
      return await updater.downloadAndOpen(pkgUrl);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('folders:list', () => foldersWithUrls());
  ipcMain.handle('folders:create', (_e, { name, cover }) => db.createFolder(name, cover));
  ipcMain.handle('folders:rename', (_e, { folderId, name }) => db.renameFolder(folderId, name));
  ipcMain.handle('folders:setCover', (_e, { folderId, srcPath }) => {
    const stored = files.importCoverImage(srcPath, folderId);
    db.updateFolderCover(folderId, stored);
    return { cover_url: pathToFileURL(stored).href };
  });
  ipcMain.handle('folders:setCoverBuffer', (_e, { folderId, buffer, ext }) => {
    const stored = files.importCoverBuffer(buffer, folderId, ext || '.jpg');
    db.updateFolderCover(folderId, stored);
    return { cover_url: pathToFileURL(stored).href };
  });
  ipcMain.handle('folders:setCoverAnimatedCrop', (_e, { folderId, srcPath, buffer, crop }) => {
    const raw = buffer ? Buffer.from(buffer) : fs.readFileSync(srcPath);
    const out = cropAnimatedGif(raw, crop);
    const stored = files.importCoverBuffer(out, folderId, '.gif');
    db.updateFolderCover(folderId, stored);
    return { cover_url: pathToFileURL(stored).href };
  });
  ipcMain.handle('folders:export', async (_e, folderId) => {
    const folder = db.getFolder(folderId);
    if (!folder) throw new Error('Folder not found');
    const r = await dialog.showSaveDialog(win, {
      title: `Export "${folder.name}" as pack`,
      defaultPath: `${folder.name.replace(/[^a-z0-9._-]+/gi, '_')}${PACK_EXT}`,
      filters: [{ name: 'Stem Rack pack', extensions: [PACK_EXT.slice(1)] }],
    });
    if (r.canceled || !r.filePath) return null;
    return exportFolder(folderId, db, files, r.filePath);
  });
  ipcMain.handle('folders:delete', (_e, { folderId, removeSounds }) => db.deleteFolder(folderId, removeSounds));
  ipcMain.handle('folders:restore', (_e, payload) => db.restoreFolder(payload));
  ipcMain.handle('folders:reorder', (_e, orderedIds) => db.reorderFolders(orderedIds));

  ipcMain.handle('sounds:list', (_e, view) => db.listSounds(view));
  ipcMain.handle('sounds:nameExists', (_e, payload) => {
    const name = typeof payload === 'string' ? payload : payload?.name;
    const exceptId = typeof payload === 'object' ? payload?.exceptId : undefined;
    return db.nameExists(name, exceptId);
  });
  ipcMain.handle('sounds:update', (_e, { id, meta }) => {
    if (!id) throw new Error('Missing sound id');
    db.updateSound(id, {
      name: meta.name,
      folder_id: meta.folderId ?? null,
      key_root: meta.keyRoot ?? null,
      key_quality: meta.keyQuality ?? null,
      bpm: meta.bpm ?? null,
      bars: meta.bars ?? null,
    }, meta.tags || []);
    return { id: Number(id) };
  });
  ipcMain.handle('sounds:markPlayed', (_e, id) => db.markPlayed(id));
  ipcMain.handle('sounds:setFavorite', (_e, { id, fav }) => db.setFavorite(id, fav));
  ipcMain.handle('sounds:delete', (_e, id) => {
    exportCache.invalidateSound(id);
    return db.deleteSound(id);
  });
  ipcMain.handle('sounds:addToFolder', (_e, { id, folderId }) => db.addSoundToFolder(id, folderId));
  ipcMain.handle('sounds:removeFromFolder', (_e, { id, folderId }) => db.removeSoundFromFolder(id, folderId));
  ipcMain.handle('sounds:clearFolders', (_e, id) => db.clearSoundFolders(id));
  ipcMain.handle('sounds:snapshot', (_e, id) => db.getSoundSnapshot(id));
  ipcMain.handle('sounds:restore', (_e, snap) => db.restoreSound(snap));

  ipcMain.handle('import:rejectDrop', (_e, filePath) => {
    if (!filePath) return { blocked: false };
    if (exportCache.isExportPath(filePath)) {
      return { blocked: true, reason: 'export' };
    }
    if (files.isLibraryPath(filePath)) {
      return { blocked: true, reason: 'library' };
    }
    return { blocked: false };
  });

  ipcMain.handle('import:pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Add WAV files',
      filters: [{ name: 'WAV audio', extensions: ['wav'] }],
      properties: ['openFile', 'multiSelections'],
    });
    return r.canceled ? [] : r.filePaths;
  });

  ipcMain.handle('import:pack', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Import Stem Rack pack',
      filters: [{ name: 'Stem Rack pack', extensions: [PACK_EXT.slice(1), LEGACY_PACK_EXT.slice(1), 'zip'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return importPack(r.filePaths[0], db, files, settings.getUsername());
  });

  ipcMain.handle('files:readBuffer', (_e, filePath) => {
    const buf = fs.readFileSync(filePath);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  ipcMain.handle('tags:list', () => db.listTags());

  function persistImport(imported, folderId, meta) {
    const author = (meta.author && String(meta.author).trim())
      || settings.getUsername()
      || null;
    const bpm = meta.bpm ?? null;
    let bars = meta.bars ?? null;
    if ((!bars || bars <= 0) && bpm && imported.lengthSeconds) {
      bars = files.barsFromDuration(imported.lengthSeconds, bpm);
    }
    const id = db.createSound({
      name: meta.name,
      file_path: imported.storedPath,
      folder_id: folderId ?? null,
      key_root: meta.keyRoot ?? null,
      key_quality: meta.keyQuality ?? null,
      bpm,
      bars,
      length_seconds: imported.lengthSeconds,
      author,
    }, meta.tags || []);
    return { id, lengthSeconds: imported.lengthSeconds, sampleRate: imported.sampleRate, author };
  }

  ipcMain.handle('import:add', (_e, { srcPath, folderId, meta }) => {
    if (!srcPath || typeof srcPath !== 'string') {
      throw new Error('Missing source path — file picker must resolve a path via webUtils.getPathForFile');
    }
    return persistImport(files.importWav(srcPath, folderId), folderId, meta);
  });

  ipcMain.handle('import:addBuffer', (_e, { buffer, fileName, folderId, meta }) => {
    if (!buffer || !fileName) throw new Error('Missing file data');
    return persistImport(files.importWavFromBuffer(buffer, fileName, folderId), folderId, meta);
  });

  ipcMain.handle('stemCutter:plan', (_e, payload) => {
    const plan = stemCutter.planStemCut({
      lengthSeconds: payload.lengthSec,
      bpm: payload.bpm,
      previewBars: payload.previewBars,
      gapBars: payload.gapBars,
      stemBars: payload.stemBars,
      trimTail: payload.trimTail,
      alignNudgeSec: payload.alignNudgeSec || 0,
    });
    return {
      totalBars: plan.totalBars,
      effectiveTotalBars: plan.effectiveTotalBars,
      fitBars: plan.fitBars,
      tailBars: plan.tailBars,
      misalignedTail: plan.misalignedTail,
      stemCount: plan.stemCount,
      unusedTailBars: plan.unusedTailBars,
    };
  });

  ipcMain.handle('stemCutter:stage', async (_e, { srcPath }) => {
    if (!srcPath) throw new Error('Missing source path');
    return stemCutter.stageSource(srcPath);
  });

  ipcMain.handle('stemCutter:stageBuffer', async (_e, { buffer, fileName }) => {
    if (!buffer || !fileName) throw new Error('Missing file data');
    return stemCutter.stageSourceBuffer(Buffer.from(buffer), fileName);
  });

  ipcMain.handle('stemCutter:processAtBpm', async (_e, payload) => {
    if (!payload?.rawPath || !payload?.bpm) throw new Error('Missing raw file or BPM');
    return stemCutter.processLoopAtBpm(payload);
  });

  ipcMain.handle('stemCutter:alignLoop', async (_e, { tempPath, bpm, alignNudgeSec }) => {
    if (!tempPath || !bpm) throw new Error('Missing file or BPM');
    return stemCutter.alignStagedLoop(tempPath, bpm, alignNudgeSec || 0);
  });

  ipcMain.handle('stemCutter:snapToBars', (_e, { tempPath, bpm }) => {
    if (!tempPath || !bpm) throw new Error('Missing file or BPM');
    return stemCutter.snapStagedToBars(tempPath, bpm);
  });

  ipcMain.handle('stemCutter:cut', (_e, payload) => {
    if (!payload?.tempPath) throw new Error('Missing staged file');
    return stemCutter.cutStems(payload.tempPath, payload);
  });

  ipcMain.handle('stemCutter:discard', (_e, session) => {
    if (session) stemCutter.discardSession(session);
    return true;
  });

  ipcMain.handle('stemCutter:import', (_e, { session, folderId, bpm, stems }) => {
    if (!Array.isArray(stems) || !stems.length) throw new Error('No stems to import');
    const author = settings.getUsername() || null;
    const ids = [];
    for (const s of stems) {
      const imported = files.importWav(s.path, folderId);
      let bars = s.bars ?? null;
      if ((!bars || bars <= 0) && bpm && imported.lengthSeconds) {
        bars = files.barsFromDuration(imported.lengthSeconds, bpm);
      }
      const id = db.createSound({
        name: s.name,
        file_path: imported.storedPath,
        folder_id: folderId ?? null,
        key_root: s.noKey ? null : (s.keyRoot ?? null),
        key_quality: s.noKey ? null : (s.keyQuality ?? null),
        bpm: bpm ?? null,
        bars,
        length_seconds: imported.lengthSeconds,
        author,
      }, s.tags || []);
      ids.push(id);
    }
    if (session) stemCutter.discardSession(session);
    return { ids, count: ids.length };
  });

  ipcMain.handle('audio:detectKey', async (_e, payload) => {
    try {
      if (payload?.filePath) return await keyDetect.detectKeyFromFile(payload.filePath);
      if (payload?.buffer) return await keyDetect.detectKeyFromBuffer(payload.buffer);
      return { ok: false, error: 'missing_source' };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('audio:stretch', async (_e, payload) => {
    const channels = payload.channels.map((ab) => new Float32Array(ab));
    const { channels: out } = await stretchSeamless(
      channels,
      payload.sampleRate,
      payload.timeRatio,
      payload.pitchScale,
      !!payload.formant,
      { seamless: payload.seamless === true, priority: payload.priority === true },
    );
    return {
      channels: out.map((c) => c.buffer),
      sampleRate: payload.sampleRate,
      length: out[0] ? out[0].length : 0,
    };
  });
  ipcMain.handle('audio:stretchCancel', () => {
    cancelStretchPipeline();
    return { ok: true };
  });

  ipcMain.handle('sounds:prepareDrag', async (_e, payload) => {
    const rb = rubberbandBuilt();
    return exportCache.exportForDrag({ ...payload, rubberband: rb });
  });

  ipcMain.handle('exports:stats', () => exportCache.stats());
  ipcMain.handle('exports:clear', () => { exportCache.clearAll(); return exportCache.stats(); });
  ipcMain.handle('exports:reveal', () => shell.openPath(exportCache.dir()));

  ipcMain.on('drag:begin', (event, payload) => {
    try {
      const rb = rubberbandBuilt();
      let filePath = payload?.cachedPath;
      if (!filePath || !fs.existsSync(filePath)) {
        filePath = exportCache.resolveForDragSync({ ...payload, rubberband: rb });
      }
      if (!filePath || !fs.existsSync(filePath)) {
        const needAsync = needsStretchExport(payload?.timeRatio, payload?.pitchScale, rb);
        event.returnValue = {
          ok: false,
          needAsync,
          error: needAsync
            ? 'Stretched export still rendering — wait for drag-ready outline'
            : 'Sound file not found',
        };
        return;
      }
      const abs = path.resolve(filePath);
      const { image: icon } = getDragIconAssets();
      event.sender.startDrag({ file: abs, files: [abs], icon });
      event.returnValue = { ok: true, path: abs };
    } catch (err) {
      console.error('[drag:begin]', err);
      event.returnValue = { ok: false, error: err.message };
    }
  });

  ipcMain.on('drag:beginMulti', (event, { paths }) => {
    try {
      const valid = (paths || [])
        .filter((p) => p && fs.existsSync(p))
        .map((p) => path.resolve(p));
      if (!valid.length) {
        event.returnValue = { ok: false, error: 'No export files ready' };
        return;
      }
      const { image: icon } = getDragIconAssets();
      event.sender.startDrag({ file: valid[0], files: valid, icon });
      event.returnValue = { ok: true, paths: valid };
    } catch (err) {
      console.error('[drag:beginMulti]', err);
      event.returnValue = { ok: false, error: err.message };
    }
  });
}
