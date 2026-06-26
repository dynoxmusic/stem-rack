// One-time removal of bundled dev seed content. New installs start with an empty library.

const LEGACY_BUNDLED_SOUND_NAMES = new Set([
  'zainwolfer',
  'grainrunner',
  'lost chapel',
  'shinjuuu s pak',
  'synth glitch loop — dimensions',
  'test guitar',
]);

const LEGACY_BUNDLED_FOLDER_NAMES = new Set([
  'hyperpop',
  'melodics',
]);

/**
 * Permanently remove sounds/folders that shipped with early dev seed imports.
 * @returns {{ sounds: number, folders: number }}
 */
function purgeLegacyBundledContent(db, files, exportCache) {
  let soundsRemoved = 0;
  for (const row of db.listAllSoundRows()) {
    if (!LEGACY_BUNDLED_SOUND_NAMES.has(String(row.name).toLowerCase())) continue;
    if (row.file_path) files.deleteLibraryFile(row.file_path);
    exportCache?.invalidateSound(row.id);
    db.hardDeleteSound(row.id);
    soundsRemoved++;
  }

  let foldersRemoved = 0;
  for (const folder of db.listFolders()) {
    if (!LEGACY_BUNDLED_FOLDER_NAMES.has(String(folder.name).toLowerCase())) continue;
    if (db.listSounds(folder.id).length > 0) continue;
    db.deleteFolder(folder.id, false);
    foldersRemoved++;
  }

  return { sounds: soundsRemoved, folders: foldersRemoved };
}

module.exports = { purgeLegacyBundledContent };
