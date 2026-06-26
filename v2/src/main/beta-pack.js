// First-run import of the bundled beta `.stemrack` library (shipped inside the installer).

const fs = require('fs');
const path = require('path');
const { importPack } = require('./pack');

function bundledBetaPackPath(resourcesPath) {
  if (!resourcesPath) return null;
  const p = path.join(resourcesPath, 'Beta.stemrack');
  return fs.existsSync(p) ? p : null;
}

function importBundledBetaPackIfNeeded({ resourcesPath, db, files, settings }) {
  const s = settings.get();
  if (s.betaPackImported) return { skipped: true, reason: 'already-imported' };

  const packPath = bundledBetaPackPath(resourcesPath);
  if (!packPath) {
    settings.set({ betaPackImported: true });
    return { skipped: true, reason: 'no-bundled-pack' };
  }

  if (db.listSounds('all').length > 0) {
    settings.set({ betaPackImported: true });
    return { skipped: true, reason: 'library-not-empty' };
  }

  try {
    const result = importPack(packPath, db, files, s.username || '');
    settings.set({
      betaPackImported: true,
      betaPackFolderId: result.folderId,
      betaPackImportedAt: Date.now(),
    });
    console.log(`[beta-pack] Imported ${result.imported} sounds → folder "${result.folderName}"`);
    return { ok: true, ...result };
  } catch (err) {
    console.error('[beta-pack] Import failed:', err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = { bundledBetaPackPath, importBundledBetaPackIfNeeded };
