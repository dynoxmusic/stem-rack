// Local persistence. Uses SQLite (better-sqlite3) when it's available, and transparently
// falls back to an IN-MEMORY store when it isn't (e.g. before you've installed the C++
// toolchain, so the app still runs end-to-end — imports just won't survive a restart yet).
// Schema follows docs/05-ROADMAP.md. Smart folders are queries, not rows.

let Database = null;
try { Database = require('better-sqlite3'); } catch (_) { /* optional — fall back to memory */ }

let backend = null;
let persistent = false;

function init(userDataDir) {
  if (Database) {
    try {
      backend = createSqliteBackend(userDataDir);
      persistent = true;
      return { persistent };
    } catch (e) {
      console.warn('[db] SQLite unavailable, using in-memory store:', e.message);
    }
  } else {
    console.warn('[db] better-sqlite3 not built — using in-memory store (no persistence yet). '
      + 'Build it later with the toolchain for persistence.');
  }
  backend = createMemoryBackend();
  persistent = false;
  return { persistent };
}

function isPersistent() { return persistent; }

// ============================ SQLite backend ============================
function createSqliteBackend(userDataDir) {
  const path = require('path');
  const db = new Database(path.join(userDataDir, 'library.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, cover_image_path TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0, is_favorite INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sounds (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, file_path TEXT NOT NULL,
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      key_root INTEGER, key_quality TEXT, bpm REAL, bars INTEGER, length_seconds REAL,
      created_at INTEGER NOT NULL, last_played_at INTEGER, is_favorite INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS sound_tags (
      sound_id INTEGER NOT NULL REFERENCES sounds(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (sound_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sounds_folder ON sounds(folder_id);
    CREATE INDEX IF NOT EXISTS idx_sounds_created ON sounds(created_at);
    CREATE INDEX IF NOT EXISTS idx_sounds_played ON sounds(last_played_at);
    CREATE TABLE IF NOT EXISTS sound_folders (
      sound_id INTEGER NOT NULL REFERENCES sounds(id) ON DELETE CASCADE,
      folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
      PRIMARY KEY (sound_id, folder_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sound_folders_folder ON sound_folders(folder_id);
  `);
  try { db.exec('ALTER TABLE sounds ADD COLUMN author TEXT'); } catch (_) { /* already exists */ }
  try { db.exec('ALTER TABLE sounds ADD COLUMN deleted_at INTEGER'); } catch (_) { /* already exists */ }
  db.exec(`INSERT OR IGNORE INTO sound_folders (sound_id, folder_id)
    SELECT id, folder_id FROM sounds WHERE folder_id IS NOT NULL`);

  const tagsForSound = (id) => db.prepare(
    'SELECT t.name FROM tags t JOIN sound_tags st ON st.tag_id=t.id WHERE st.sound_id=? ORDER BY t.name'
  ).all(id).map((r) => r.name);
  const folderIdsForSound = (id) => db.prepare(
    'SELECT folder_id FROM sound_folders WHERE sound_id=? ORDER BY folder_id'
  ).all(Number(id)).map((r) => r.folder_id);
  const mapSoundRow = (r) => ({
    ...r,
    is_favorite: !!r.is_favorite,
    tags: tagsForSound(r.id),
    folder_ids: folderIdsForSound(r.id),
  });

  return {
    listFolders: () => db.prepare('SELECT * FROM folders ORDER BY sort_order ASC, name ASC').all(),
    getFolder: (id) => db.prepare('SELECT * FROM folders WHERE id=?').get(Number(id)),
    updateFolderCover: (id, coverPath) => {
      db.prepare('UPDATE folders SET cover_image_path=? WHERE id=?').run(coverPath, Number(id));
    },
    renameFolder(id, name) {
      const trimmed = String(name || '').trim();
      if (!trimmed) throw new Error('Folder name required');
      const fid = Number(id);
      const folder = db.prepare('SELECT * FROM folders WHERE id=?').get(fid);
      if (!folder) throw new Error('Folder not found');
      const dup = db.prepare('SELECT id FROM folders WHERE lower(name)=lower(?) AND id!=? LIMIT 1').get(trimmed, fid);
      if (dup) throw new Error('A folder with that name already exists');
      db.prepare('UPDATE folders SET name=? WHERE id=?').run(trimmed, fid);
      return { id: fid, before: folder.name, after: trimmed };
    },
    createFolder(name, cover) {
      const trimmed = String(name || '').trim();
      if (!trimmed) throw new Error('Folder name required');
      const existing = db.prepare('SELECT id FROM folders WHERE lower(name)=lower(?) LIMIT 1').get(trimmed);
      if (existing) return existing.id;
      const m = db.prepare('SELECT COALESCE(MAX(sort_order),0) AS m FROM folders').get().m;
      return db.prepare('INSERT INTO folders (name,cover_image_path,sort_order) VALUES (?,?,?)')
        .run(trimmed, cover || null, m + 1).lastInsertRowid;
    },
    createSound(s, tags) {
      const tx = db.transaction((s, tags) => {
        const info = db.prepare(`INSERT INTO sounds
          (name,file_path,folder_id,key_root,key_quality,bpm,bars,length_seconds,created_at,is_favorite,author)
          VALUES (@name,@file_path,@folder_id,@key_root,@key_quality,@bpm,@bars,@length_seconds,@created_at,0,@author)`).run({
          name: s.name, file_path: s.file_path, folder_id: s.folder_id ?? null,
          key_root: s.key_root ?? null, key_quality: s.key_quality ?? null,
          bpm: s.bpm ?? null, bars: s.bars ?? null, length_seconds: s.length_seconds ?? null,
          created_at: Date.now(), author: s.author ?? null,
        });
        const id = info.lastInsertRowid;
        for (const name of tags || []) {
          const tn = String(name).trim().toLowerCase();
          if (!tn) continue;
          let tagRow = db.prepare('SELECT id FROM tags WHERE lower(name)=?').get(tn);
          if (!tagRow) {
            db.prepare('INSERT INTO tags (name) VALUES (?)').run(tn);
            tagRow = db.prepare('SELECT id FROM tags WHERE name=?').get(tn);
          }
          db.prepare('INSERT OR IGNORE INTO sound_tags (sound_id,tag_id) VALUES (?,?)').run(id, tagRow.id);
        }
        if (s.folder_id != null) {
          db.prepare('INSERT OR IGNORE INTO sound_folders (sound_id, folder_id) VALUES (?,?)').run(id, s.folder_id);
        }
        return id;
      });
      return tx(s, tags);
    },
    markPlayed: (id) => db.prepare('UPDATE sounds SET last_played_at=? WHERE id=? AND deleted_at IS NULL').run(Date.now(), id),
    setFavorite: (id, fav) => db.prepare('UPDATE sounds SET is_favorite=? WHERE id=? AND deleted_at IS NULL').run(fav ? 1 : 0, id),
    deleteSound(id) {
      db.prepare('UPDATE sounds SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(Date.now(), Number(id));
    },
    setSoundDeletedAt(id, deletedAt) {
      db.prepare('UPDATE sounds SET deleted_at=? WHERE id=? AND deleted_at IS NOT NULL').run(Number(deletedAt), Number(id));
    },
    hardDeleteSound: (id) => db.prepare('DELETE FROM sounds WHERE id=?').run(Number(id)),
    listSoundsDeletedBefore(cutoffMs) {
      return db.prepare('SELECT id, file_path FROM sounds WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(Number(cutoffMs));
    },
    listAllSoundRows() {
      return db.prepare('SELECT id, name, file_path FROM sounds').all();
    },
    nameExists(name, exceptId) {
      if (exceptId != null) {
        return !!db.prepare('SELECT 1 FROM sounds WHERE lower(name)=lower(?) AND id!=? AND deleted_at IS NULL LIMIT 1').get(name, Number(exceptId));
      }
      return !!db.prepare('SELECT 1 FROM sounds WHERE lower(name)=lower(?) AND deleted_at IS NULL LIMIT 1').get(name);
    },
    updateSound(id, meta, tags) {
      const sid = Number(id);
      if (!db.prepare('SELECT 1 FROM sounds WHERE id=? AND deleted_at IS NULL').get(sid)) {
        throw new Error('Sound not found');
      }
      const tx = db.transaction((meta, tags) => {
        db.prepare(`UPDATE sounds SET name=@name,folder_id=@folder_id,key_root=@key_root,key_quality=@key_quality,bpm=@bpm,bars=@bars WHERE id=@id`).run({
          id: sid,
          name: meta.name,
          folder_id: meta.folder_id ?? null,
          key_root: meta.key_root ?? null,
          key_quality: meta.key_quality ?? null,
          bpm: meta.bpm ?? null,
          bars: meta.bars ?? null,
        });
        db.prepare('DELETE FROM sound_tags WHERE sound_id=?').run(Number(id));
        for (const name of tags || []) {
          const tn = String(name).trim().toLowerCase();
          if (!tn) continue;
          let tagRow = db.prepare('SELECT id FROM tags WHERE lower(name)=?').get(tn);
          if (!tagRow) {
            db.prepare('INSERT INTO tags (name) VALUES (?)').run(tn);
            tagRow = db.prepare('SELECT id FROM tags WHERE name=?').get(tn);
          }
          db.prepare('INSERT OR IGNORE INTO sound_tags (sound_id,tag_id) VALUES (?,?)').run(Number(id), tagRow.id);
        }
        if (meta.folder_id != null) {
          db.prepare('INSERT OR IGNORE INTO sound_folders (sound_id, folder_id) VALUES (?,?)')
            .run(Number(id), meta.folder_id);
        }
      });
      tx(meta, tags);
      return Number(id);
    },
    tagsForSound,
    listTags: () => {
      const seen = new Set();
      const out = [];
      for (const r of db.prepare(`SELECT t.name, COUNT(*) AS cnt FROM tags t
        INNER JOIN sound_tags st ON st.tag_id = t.id
        INNER JOIN sounds s ON s.id = st.sound_id AND s.deleted_at IS NULL
        GROUP BY t.id
        ORDER BY cnt DESC, lower(t.name) ASC`).all()) {
        const n = r.name.toLowerCase();
        if (!seen.has(n)) { seen.add(n); out.push(n); }
      }
      return out;
    },
    listSounds(view) {
      let rows;
      if (view === 'added') rows = db.prepare('SELECT * FROM sounds WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20').all();
      else if (view === 'played') rows = db.prepare('SELECT * FROM sounds WHERE deleted_at IS NULL AND last_played_at IS NOT NULL ORDER BY last_played_at DESC LIMIT 50').all();
      else if (view === 'favorites') rows = db.prepare('SELECT * FROM sounds WHERE deleted_at IS NULL AND is_favorite=1 ORDER BY created_at DESC').all();
      else if (view === 'all' || view == null) rows = db.prepare('SELECT * FROM sounds WHERE deleted_at IS NULL ORDER BY created_at DESC').all();
      else {
        rows = db.prepare(`SELECT s.* FROM sounds s
          INNER JOIN sound_folders sf ON sf.sound_id = s.id
          WHERE sf.folder_id=? AND s.deleted_at IS NULL ORDER BY s.created_at DESC`).all(Number(view));
      }
      return rows.map(mapSoundRow);
    },
    addSoundToFolder(soundId, folderId) {
      const sid = Number(soundId);
      const fid = Number(folderId);
      if (!db.prepare('SELECT 1 FROM folders WHERE id=?').get(fid)) throw new Error('Folder not found');
      if (!db.prepare('SELECT 1 FROM sounds WHERE id=? AND deleted_at IS NULL').get(sid)) throw new Error('Sound not found');
      db.prepare('INSERT OR IGNORE INTO sound_folders (sound_id, folder_id) VALUES (?,?)').run(sid, fid);
      const row = db.prepare('SELECT folder_id FROM sounds WHERE id=?').get(sid);
      if (row && row.folder_id == null) {
        db.prepare('UPDATE sounds SET folder_id=? WHERE id=?').run(fid, sid);
      }
      return folderIdsForSound(sid);
    },
    removeSoundFromFolder(soundId, folderId) {
      const sid = Number(soundId);
      const fid = Number(folderId);
      db.prepare('DELETE FROM sound_folders WHERE sound_id=? AND folder_id=?').run(sid, fid);
      const row = db.prepare('SELECT folder_id FROM sounds WHERE id=?').get(sid);
      if (row && row.folder_id === fid) {
        const next = folderIdsForSound(sid)[0] ?? null;
        db.prepare('UPDATE sounds SET folder_id=? WHERE id=?').run(next, sid);
      }
      return folderIdsForSound(sid);
    },
    clearSoundFolders(soundId) {
      const sid = Number(soundId);
      db.prepare('DELETE FROM sound_folders WHERE sound_id=?').run(sid);
      db.prepare('UPDATE sounds SET folder_id=NULL WHERE id=?').run(sid);
      return [];
    },
    getSoundSnapshot(id) {
      const sid = Number(id);
      const row = db.prepare('SELECT * FROM sounds WHERE id=?').get(sid);
      if (!row) return null;
      return {
        ...row,
        is_favorite: !!row.is_favorite,
        tags: tagsForSound(sid),
        folder_ids: folderIdsForSound(sid),
      };
    },
    restoreSound(snap) {
      const s = snap;
      db.prepare(`INSERT OR REPLACE INTO sounds
        (id,name,file_path,folder_id,key_root,key_quality,bpm,bars,length_seconds,created_at,last_played_at,is_favorite,author,deleted_at)
        VALUES (@id,@name,@file_path,@folder_id,@key_root,@key_quality,@bpm,@bars,@length_seconds,@created_at,@last_played_at,@is_favorite,@author,@deleted_at)`).run({
        id: Number(s.id),
        name: s.name,
        file_path: s.file_path,
        folder_id: s.folder_id ?? null,
        key_root: s.key_root ?? null,
        key_quality: s.key_quality ?? null,
        bpm: s.bpm ?? null,
        bars: s.bars ?? null,
        length_seconds: s.length_seconds ?? null,
        created_at: s.created_at ?? Date.now(),
        last_played_at: s.last_played_at ?? null,
        is_favorite: s.is_favorite ? 1 : 0,
        author: s.author ?? null,
        deleted_at: null,
      });
      db.prepare('DELETE FROM sound_tags WHERE sound_id=?').run(Number(s.id));
      for (const name of s.tags || []) {
        const tn = String(name).trim().toLowerCase();
        if (!tn) continue;
        let tagRow = db.prepare('SELECT id FROM tags WHERE lower(name)=?').get(tn);
        if (!tagRow) {
          db.prepare('INSERT INTO tags (name) VALUES (?)').run(tn);
          tagRow = db.prepare('SELECT id FROM tags WHERE name=?').get(tn);
        }
        db.prepare('INSERT OR IGNORE INTO sound_tags (sound_id,tag_id) VALUES (?,?)').run(Number(s.id), tagRow.id);
      }
      db.prepare('DELETE FROM sound_folders WHERE sound_id=?').run(Number(s.id));
      for (const fid of s.folder_ids || []) {
        db.prepare('INSERT OR IGNORE INTO sound_folders (sound_id, folder_id) VALUES (?,?)').run(Number(s.id), Number(fid));
      }
      return Number(s.id);
    },
    deleteFolder(folderId, removeSounds = false) {
      const fid = Number(folderId);
      const folder = db.prepare('SELECT * FROM folders WHERE id=?').get(fid);
      if (!folder) throw new Error('Folder not found');
      const memberships = db.prepare('SELECT sound_id, folder_id FROM sound_folders WHERE folder_id=?').all(fid);
      const soundIds = [...new Set(memberships.map((m) => m.sound_id))];
      const deletedSounds = [];
      if (removeSounds) {
        for (const sid of soundIds) {
          const snap = this.getSoundSnapshot(sid);
          if (snap) deletedSounds.push(snap);
          this.deleteSound(sid);
        }
      } else {
        for (const sid of soundIds) {
          db.prepare('DELETE FROM sound_folders WHERE sound_id=? AND folder_id=?').run(sid, fid);
          const row = db.prepare('SELECT folder_id FROM sounds WHERE id=?').get(sid);
          if (row && row.folder_id === fid) {
            const next = folderIdsForSound(sid)[0] ?? null;
            db.prepare('UPDATE sounds SET folder_id=? WHERE id=?').run(next, sid);
          }
        }
      }
      db.prepare('DELETE FROM folders WHERE id=?').run(fid);
      return { folder, memberships, deletedSounds, removeSounds: !!removeSounds };
    },
    restoreFolder(payload) {
      const { folder, memberships, deletedSounds } = payload;
      db.prepare(`INSERT OR REPLACE INTO folders (id,name,cover_image_path,sort_order,is_favorite)
        VALUES (@id,@name,@cover_image_path,@sort_order,@is_favorite)`).run({
        id: Number(folder.id),
        name: folder.name,
        cover_image_path: folder.cover_image_path ?? null,
        sort_order: folder.sort_order ?? 0,
        is_favorite: folder.is_favorite ? 1 : 0,
      });
      for (const snap of deletedSounds || []) this.restoreSound(snap);
      for (const m of memberships || []) {
        db.prepare('INSERT OR IGNORE INTO sound_folders (sound_id, folder_id) VALUES (?,?)')
          .run(Number(m.sound_id), Number(m.folder_id));
      }
      return Number(folder.id);
    },
    reorderFolders(orderedIds) {
      const tx = db.transaction((ids) => {
        ids.forEach((id, i) => {
          db.prepare('UPDATE folders SET sort_order=? WHERE id=?').run(i + 1, Number(id));
        });
      });
      tx(orderedIds || []);
    },
  };
}

// ============================ in-memory backend ============================
function createMemoryBackend() {
  const folders = [];
  const sounds = [];
  const soundFolders = [];
  let fId = 1, sId = 1, playSeq = 1;

  const folderIdsForSound = (id) => soundFolders
    .filter((sf) => sf.sound_id === Number(id))
    .map((sf) => sf.folder_id)
    .sort((a, b) => a - b);
  const mapSoundRow = (r) => ({
    ...r,
    is_favorite: !!r.is_favorite,
    tags: r.tags.slice(),
    folder_ids: folderIdsForSound(r.id),
  });
  const linkSoundFolder = (soundId, folderId) => {
    const sid = Number(soundId);
    const fid = Number(folderId);
    if (!soundFolders.some((sf) => sf.sound_id === sid && sf.folder_id === fid)) {
      soundFolders.push({ sound_id: sid, folder_id: fid });
    }
  };
  return {
    listFolders: () => folders.slice().sort((a, b) =>
      (a.sort_order - b.sort_order) || a.name.localeCompare(b.name)),
    getFolder: (id) => folders.find((f) => f.id === Number(id)),
    updateFolderCover: (id, coverPath) => {
      const f = folders.find((x) => x.id === Number(id));
      if (f) f.cover_image_path = coverPath;
    },
    renameFolder(id, name) {
      const trimmed = String(name || '').trim();
      if (!trimmed) throw new Error('Folder name required');
      const fid = Number(id);
      const folder = folders.find((f) => f.id === fid);
      if (!folder) throw new Error('Folder not found');
      const dup = folders.find((f) => f.id !== fid && f.name.toLowerCase() === trimmed.toLowerCase());
      if (dup) throw new Error('A folder with that name already exists');
      const before = folder.name;
      folder.name = trimmed;
      return { id: fid, before, after: trimmed };
    },
    createFolder(name, cover) {
      const trimmed = String(name || '').trim();
      if (!trimmed) throw new Error('Folder name required');
      const hit = folders.find((f) => f.name.toLowerCase() === trimmed.toLowerCase());
      if (hit) return hit.id;
      const id = fId++;
      folders.push({ id, name: trimmed, cover_image_path: cover || null, sort_order: folders.length + 1, is_favorite: 0 });
      return id;
    },
    createSound(s, tags) {
      const id = sId++;
      sounds.push({
        id, name: s.name, file_path: s.file_path, folder_id: s.folder_id ?? null,
        key_root: s.key_root ?? null, key_quality: s.key_quality ?? null,
        bpm: s.bpm ?? null, bars: s.bars ?? null, length_seconds: s.length_seconds ?? null,
        created_at: Date.now(), last_played_at: null, _playSeq: 0, is_favorite: 0,
        author: s.author ?? null, deleted_at: null,
        tags: (tags || []).map((t) => String(t).trim().toLowerCase()),
      });
      if (s.folder_id != null) linkSoundFolder(id, s.folder_id);
      return id;
    },
    markPlayed(id) {
      const s = sounds.find((x) => x.id === id && !x.deleted_at);
      if (s) { s.last_played_at = Date.now(); s._playSeq = playSeq++; }
    },
    setFavorite(id, fav) {
      const s = sounds.find((x) => x.id === id && !x.deleted_at);
      if (s) s.is_favorite = fav ? 1 : 0;
    },
    deleteSound(id) {
      const s = sounds.find((x) => x.id === Number(id));
      if (s && !s.deleted_at) s.deleted_at = Date.now();
    },
    setSoundDeletedAt(id, deletedAt) {
      const s = sounds.find((x) => x.id === Number(id));
      if (s && s.deleted_at != null) s.deleted_at = Number(deletedAt);
    },
    hardDeleteSound(id) {
      const sid = Number(id);
      const i = sounds.findIndex((x) => x.id === sid);
      if (i >= 0) sounds.splice(i, 1);
      for (let j = soundFolders.length - 1; j >= 0; j--) {
        if (soundFolders[j].sound_id === sid) soundFolders.splice(j, 1);
      }
    },
    listSoundsDeletedBefore(cutoffMs) {
      return sounds
        .filter((s) => s.deleted_at != null && s.deleted_at < cutoffMs)
        .map((s) => ({ id: s.id, file_path: s.file_path }));
    },
    listAllSoundRows() {
      return sounds.map((s) => ({ id: s.id, name: s.name, file_path: s.file_path }));
    },
    nameExists(name, exceptId) {
      const n = String(name).toLowerCase();
      return sounds.some((s) => !s.deleted_at && s.name.toLowerCase() === n && (exceptId == null || s.id !== Number(exceptId)));
    },
    updateSound(id, meta, tags) {
      const s = sounds.find((x) => x.id === Number(id) && !x.deleted_at);
      if (!s) throw new Error('Sound not found');
      s.name = meta.name;
      s.folder_id = meta.folder_id ?? null;
      s.key_root = meta.key_root ?? null;
      s.key_quality = meta.key_quality ?? null;
      s.bpm = meta.bpm ?? null;
      s.bars = meta.bars ?? null;
      s.tags = (tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
      if (meta.folder_id != null) linkSoundFolder(s.id, meta.folder_id);
      return s.id;
    },
    tagsForSound: (id) => { const s = sounds.find((x) => x.id === id); return s ? s.tags.slice() : []; },
    listTags: () => {
      const counts = new Map();
      for (const s of sounds) {
        if (s.deleted_at) continue;
        for (const t of s.tags) counts.set(t, (counts.get(t) || 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([name]) => name);
    },
    listSounds(view) {
      let rows = sounds.filter((s) => !s.deleted_at);
      if (view === 'added') rows = rows.sort((a, b) => b.created_at - a.created_at).slice(0, 20);
      else if (view === 'played') rows = rows.filter((s) => s.last_played_at != null).sort((a, b) => b._playSeq - a._playSeq).slice(0, 50);
      else if (view === 'favorites') rows = rows.filter((s) => s.is_favorite).sort((a, b) => b.created_at - a.created_at);
      else if (view === 'all' || view == null) rows = rows.sort((a, b) => b.created_at - a.created_at);
      else rows = rows.filter((s) => folderIdsForSound(s.id).includes(Number(view)))
        .sort((a, b) => b.created_at - a.created_at);
      return rows.map(mapSoundRow);
    },
    addSoundToFolder(soundId, folderId) {
      const s = sounds.find((x) => x.id === Number(soundId) && !x.deleted_at);
      if (!s) throw new Error('Sound not found');
      if (!folders.find((f) => f.id === Number(folderId))) throw new Error('Folder not found');
      linkSoundFolder(soundId, folderId);
      if (s.folder_id == null) s.folder_id = Number(folderId);
      return folderIdsForSound(soundId);
    },
    removeSoundFromFolder(soundId, folderId) {
      const sid = Number(soundId);
      const fid = Number(folderId);
      for (let i = soundFolders.length - 1; i >= 0; i--) {
        if (soundFolders[i].sound_id === sid && soundFolders[i].folder_id === fid) soundFolders.splice(i, 1);
      }
      const s = sounds.find((x) => x.id === sid);
      if (s && s.folder_id === fid) s.folder_id = folderIdsForSound(sid)[0] ?? null;
      return folderIdsForSound(sid);
    },
    clearSoundFolders(soundId) {
      const sid = Number(soundId);
      for (let i = soundFolders.length - 1; i >= 0; i--) {
        if (soundFolders[i].sound_id === sid) soundFolders.splice(i, 1);
      }
      const s = sounds.find((x) => x.id === sid);
      if (s) s.folder_id = null;
      return [];
    },
    getSoundSnapshot(id) {
      const s = sounds.find((x) => x.id === Number(id));
      if (!s) return null;
      return {
        id: s.id, name: s.name, file_path: s.file_path, folder_id: s.folder_id ?? null,
        key_root: s.key_root ?? null, key_quality: s.key_quality ?? null,
        bpm: s.bpm ?? null, bars: s.bars ?? null, length_seconds: s.length_seconds ?? null,
        created_at: s.created_at, last_played_at: s.last_played_at ?? null,
        is_favorite: !!s.is_favorite, author: s.author ?? null,
        tags: s.tags.slice(), folder_ids: folderIdsForSound(s.id),
      };
    },
    restoreSound(snap) {
      const sid = Number(snap.id);
      let s = sounds.find((x) => x.id === sid);
      if (!s) {
        s = {
          id: sid, name: snap.name, file_path: snap.file_path, folder_id: snap.folder_id ?? null,
          key_root: snap.key_root ?? null, key_quality: snap.key_quality ?? null,
          bpm: snap.bpm ?? null, bars: snap.bars ?? null, length_seconds: snap.length_seconds ?? null,
          created_at: snap.created_at ?? Date.now(), last_played_at: snap.last_played_at ?? null,
          _playSeq: 0, is_favorite: snap.is_favorite ? 1 : 0, author: snap.author ?? null,
          deleted_at: null, tags: [],
        };
        sounds.push(s);
        if (sid >= sId) sId = sid + 1;
      } else {
        Object.assign(s, {
          name: snap.name, file_path: snap.file_path, folder_id: snap.folder_id ?? null,
          key_root: snap.key_root ?? null, key_quality: snap.key_quality ?? null,
          bpm: snap.bpm ?? null, bars: snap.bars ?? null, length_seconds: snap.length_seconds ?? null,
          created_at: snap.created_at ?? s.created_at, last_played_at: snap.last_played_at ?? null,
          is_favorite: snap.is_favorite ? 1 : 0, author: snap.author ?? null, deleted_at: null,
        });
      }
      s.tags = (snap.tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
      for (let i = soundFolders.length - 1; i >= 0; i--) {
        if (soundFolders[i].sound_id === sid) soundFolders.splice(i, 1);
      }
      for (const fid of snap.folder_ids || []) linkSoundFolder(sid, fid);
      return sid;
    },
    deleteFolder(folderId, removeSounds = false) {
      const fid = Number(folderId);
      const folder = folders.find((f) => f.id === fid);
      if (!folder) throw new Error('Folder not found');
      const memberships = soundFolders.filter((sf) => sf.folder_id === fid).map((sf) => ({ ...sf }));
      const soundIds = [...new Set(memberships.map((m) => m.sound_id))];
      const deletedSounds = [];
      if (removeSounds) {
        for (const sid of soundIds) {
          const snap = this.getSoundSnapshot(sid);
          if (snap) deletedSounds.push(snap);
          this.deleteSound(sid);
        }
      } else {
        for (const sid of soundIds) {
          for (let i = soundFolders.length - 1; i >= 0; i--) {
            if (soundFolders[i].sound_id === sid && soundFolders[i].folder_id === fid) soundFolders.splice(i, 1);
          }
          const s = sounds.find((x) => x.id === sid);
          if (s && s.folder_id === fid) s.folder_id = folderIdsForSound(sid)[0] ?? null;
        }
      }
      const fi = folders.findIndex((f) => f.id === fid);
      if (fi >= 0) folders.splice(fi, 1);
      return { folder: { ...folder }, memberships, deletedSounds, removeSounds: !!removeSounds };
    },
    restoreFolder(payload) {
      const { folder, memberships, deletedSounds } = payload;
      if (!folders.some((f) => f.id === folder.id)) {
        folders.push({
          id: folder.id, name: folder.name, cover_image_path: folder.cover_image_path ?? null,
          sort_order: folder.sort_order ?? folders.length + 1, is_favorite: folder.is_favorite ? 1 : 0,
        });
        if (folder.id >= fId) fId = folder.id + 1;
      }
      for (const snap of deletedSounds || []) this.restoreSound(snap);
      for (const m of memberships || []) linkSoundFolder(m.sound_id, m.folder_id);
      return folder.id;
    },
    reorderFolders(orderedIds) {
      (orderedIds || []).forEach((id, i) => {
        const f = folders.find((x) => x.id === Number(id));
        if (f) f.sort_order = i + 1;
      });
    },
  };
}

// ============================ public API (delegates) ============================
module.exports = {
  init, isPersistent,
  listFolders: (...a) => backend.listFolders(...a),
  getFolder: (...a) => backend.getFolder(...a),
  updateFolderCover: (...a) => backend.updateFolderCover(...a),
  renameFolder: (...a) => backend.renameFolder(...a),
  createFolder: (...a) => backend.createFolder(...a),
  createSound: (...a) => backend.createSound(...a),
  markPlayed: (...a) => backend.markPlayed(...a),
  setFavorite: (...a) => backend.setFavorite(...a),
  deleteSound: (...a) => backend.deleteSound(...a),
  setSoundDeletedAt: (...a) => backend.setSoundDeletedAt(...a),
  hardDeleteSound: (...a) => backend.hardDeleteSound(...a),
  listSoundsDeletedBefore: (...a) => backend.listSoundsDeletedBefore(...a),
  listAllSoundRows: (...a) => backend.listAllSoundRows(...a),
  nameExists: (...a) => backend.nameExists(...a),
  updateSound: (...a) => backend.updateSound(...a),
  tagsForSound: (...a) => backend.tagsForSound(...a),
  listSounds: (...a) => backend.listSounds(...a),
  listTags: (...a) => backend.listTags(...a),
  addSoundToFolder: (...a) => backend.addSoundToFolder(...a),
  removeSoundFromFolder: (...a) => backend.removeSoundFromFolder(...a),
  clearSoundFolders: (...a) => backend.clearSoundFolders(...a),
  getSoundSnapshot: (...a) => backend.getSoundSnapshot(...a),
  restoreSound: (...a) => backend.restoreSound(...a),
  deleteFolder: (...a) => backend.deleteFolder(...a),
  restoreFolder: (...a) => backend.restoreFolder(...a),
  reorderFolders: (...a) => backend.reorderFolders(...a),
};
