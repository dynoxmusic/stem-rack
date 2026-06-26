const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getFilePath: (file) => webUtils.getPathForFile(file),
  engineStatus: () => ipcRenderer.invoke('engine:status'),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (partial) => ipcRenderer.invoke('settings:set', partial),
  },
  folders: {
    list: () => ipcRenderer.invoke('folders:list'),
    create: (name, cover) => ipcRenderer.invoke('folders:create', { name, cover }),
    rename: (folderId, name) => ipcRenderer.invoke('folders:rename', { folderId, name }),
    setCover: (folderId, srcPath) => ipcRenderer.invoke('folders:setCover', { folderId, srcPath }),
    setCoverBuffer: (folderId, buffer, ext) => ipcRenderer.invoke('folders:setCoverBuffer', { folderId, buffer, ext }),
    setCoverAnimatedCrop: (payload) => ipcRenderer.invoke('folders:setCoverAnimatedCrop', payload),
    export: (folderId) => ipcRenderer.invoke('folders:export', folderId),
    delete: (folderId, removeSounds) => ipcRenderer.invoke('folders:delete', { folderId, removeSounds }),
    restore: (payload) => ipcRenderer.invoke('folders:restore', payload),
    reorder: (orderedIds) => ipcRenderer.invoke('folders:reorder', orderedIds),
  },
  sounds: {
    list: (view) => ipcRenderer.invoke('sounds:list', view),
    nameExists: (name, exceptId) => ipcRenderer.invoke('sounds:nameExists', { name, exceptId }),
    update: (id, meta) => ipcRenderer.invoke('sounds:update', { id, meta }),
    markPlayed: (id) => ipcRenderer.invoke('sounds:markPlayed', id),
    setFavorite: (id, fav) => ipcRenderer.invoke('sounds:setFavorite', { id, fav }),
    delete: (id) => ipcRenderer.invoke('sounds:delete', id),
    addToFolder: (id, folderId) => ipcRenderer.invoke('sounds:addToFolder', { id, folderId }),
    removeFromFolder: (id, folderId) => ipcRenderer.invoke('sounds:removeFromFolder', { id, folderId }),
    clearFolders: (id) => ipcRenderer.invoke('sounds:clearFolders', id),
    snapshot: (id) => ipcRenderer.invoke('sounds:snapshot', id),
    restore: (snap) => ipcRenderer.invoke('sounds:restore', snap),
    prepareDrag: (payload) => ipcRenderer.invoke('sounds:prepareDrag', payload),
    beginFileDrag: (payload) => ipcRenderer.sendSync('drag:begin', payload),
    beginMultiFileDrag: (payload) => ipcRenderer.sendSync('drag:beginMulti', payload),
  },
  exports: {
    stats: () => ipcRenderer.invoke('exports:stats'),
    clear: () => ipcRenderer.invoke('exports:clear'),
    reveal: () => ipcRenderer.invoke('exports:reveal'),
  },
  import: {
    pick: () => ipcRenderer.invoke('import:pick'),
    add: (srcPath, folderId, meta) => ipcRenderer.invoke('import:add', { srcPath, folderId, meta }),
    addBuffer: (buffer, fileName, folderId, meta) => ipcRenderer.invoke('import:addBuffer', { buffer, fileName, folderId, meta }),
    pack: () => ipcRenderer.invoke('import:pack'),
    rejectDrop: (filePath) => ipcRenderer.invoke('import:rejectDrop', filePath),
  },
  files: {
    readBuffer: (filePath) => ipcRenderer.invoke('files:readBuffer', filePath),
  },
  tags: {
    list: () => ipcRenderer.invoke('tags:list'),
  },
  stretch: (payload) => ipcRenderer.invoke('audio:stretch', payload),
  stretchCancel: () => ipcRenderer.invoke('audio:stretchCancel'),
  detectKey: (payload) => ipcRenderer.invoke('audio:detectKey', payload),
  bridge: {
    getState: () => ipcRenderer.invoke('bridge:state'),
    setStandaloneOverride: (on) => ipcRenderer.invoke('bridge:setStandalone', on),
    previewStart: (payload) => ipcRenderer.invoke('bridge:previewStart', payload),
    previewStop: (id) => ipcRenderer.invoke('bridge:previewStop', { id }),
    onState: (cb) => {
      const handler = (_e, st) => cb(st);
      ipcRenderer.on('bridge:state', handler);
      return () => ipcRenderer.removeListener('bridge:state', handler);
    },
  },
  stemCutter: {
    plan: (payload) => ipcRenderer.invoke('stemCutter:plan', payload),
    stage: (srcPath) => ipcRenderer.invoke('stemCutter:stage', { srcPath }),
    stageBuffer: (buffer, fileName) => ipcRenderer.invoke('stemCutter:stageBuffer', { buffer, fileName }),
    processAtBpm: (payload) => ipcRenderer.invoke('stemCutter:processAtBpm', payload),
    alignLoop: (payload) => ipcRenderer.invoke('stemCutter:alignLoop', payload),
    snapToBars: (tempPath, bpm) => ipcRenderer.invoke('stemCutter:snapToBars', { tempPath, bpm }),
    cut: (payload) => ipcRenderer.invoke('stemCutter:cut', payload),
    discard: (session) => ipcRenderer.invoke('stemCutter:discard', session),
    import: (payload) => ipcRenderer.invoke('stemCutter:import', payload),
  },
  updater: {
    info: () => ipcRenderer.invoke('updater:info'),
    check: () => ipcRenderer.invoke('updater:check'),
    download: (pkgUrl) => ipcRenderer.invoke('updater:download', pkgUrl),
    onAvailable: (cb) => {
      const handler = (_e, payload) => cb(payload);
      ipcRenderer.on('updater:available', handler);
      return () => ipcRenderer.removeListener('updater:available', handler);
    },
  },
});
