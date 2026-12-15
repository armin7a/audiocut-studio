/**
 * AudioCut Studio – Bibliothek
 * Speichert Dateien und Wiedergabelisten lokal im Browser (IndexedDB).
 * Nichts wird hochgeladen: die Daten bleiben auf diesem Gerät, in diesem Browser.
 */
(() => {
  'use strict';

  const DB_NAME = 'audiocut-library';
  const DB_VERSION = 1;
  const MEDIA_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|weba|webm|mp4|m4v|mov|mkv)$/i;

  let dbPromise = null;

  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) {
          reject(new Error('IndexedDB wird von diesem Browser nicht unterstützt'));
          return;
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('playlists')) db.createObjectStore('playlists', { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const db = req.result;
          // Öffnet ein anderer Tab eine neuere Version, Verbindung freigeben
          db.onversionchange = () => { db.close(); dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; reject(req.error); };
        req.onblocked = () => console.warn('Bibliothek: Datenbank-Upgrade wartet auf andere Tabs');
      });
    }
    return dbPromise;
  }

  // Führt fn innerhalb einer Transaktion aus und wartet, bis sie abgeschlossen ist
  async function tx(stores, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let result;
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Transaktion abgebrochen'));
      const s = Array.isArray(stores) ? stores.map(n => t.objectStore(n)) : [t.objectStore(stores)];
      result = fn(...s);
    });
  }

  const reqValue = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const newId = () => (crypto.randomUUID ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

  function isMediaFile(file) {
    return /^(audio|video)\//.test(file.type) || MEDIA_EXT.test(file.name);
  }

  // Dauer über die Metadaten ermitteln (ohne die ganze Datei zu dekodieren)
  function probeDuration(blob) {
    return new Promise(resolve => {
      const media = document.createElement('audio');
      const url = URL.createObjectURL(blob);
      let done = false;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        media.removeAttribute('src');
        media.load();
        URL.revokeObjectURL(url);
        resolve(value);
      };
      const timer = setTimeout(() => finish(0), 8000);
      media.preload = 'metadata';
      media.onloadedmetadata = () => finish(isFinite(media.duration) ? media.duration : 0);
      media.onerror = () => finish(0);
      media.src = url;
    });
  }

  function titleFromName(name) {
    return name.replace(/\.[^/.]+$/, '').replace(/[_]+/g, ' ').trim() || name;
  }

  /**
   * Speichert Dateien in der Bibliothek. Nicht unterstützte Dateien werden übersprungen.
   * onProgress(fertig, gesamt) meldet den Fortschritt.
   */
  async function addFiles(fileList, onProgress) {
    const files = Array.from(fileList).filter(isMediaFile);
    const added = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const duration = await probeDuration(file);
      const track = {
        id: newId(),
        name: file.name,
        title: titleFromName(file.name),
        folder: (file.webkitRelativePath || '').split('/').slice(0, -1).join('/'),
        type: file.type || '',
        size: file.size,
        duration,
        addedAt: Date.now()
      };
      await tx(['tracks', 'blobs'], 'readwrite', (tracks, blobs) => {
        tracks.put(track);
        blobs.put({ id: track.id, blob: file });
      });
      added.push(track);
      if (onProgress) onProgress(i + 1, files.length);
    }
    return { added, skipped: fileList.length - files.length };
  }

  async function listTracks() {
    const all = await tx('tracks', 'readonly', s => reqValue(s.getAll()));
    return (await all).sort((a, b) => a.addedAt - b.addedAt);
  }

  async function getBlob(id) {
    const rec = await tx('blobs', 'readonly', s => reqValue(s.get(id)));
    return (await rec)?.blob || null;
  }

  async function updateTrack(track) {
    await tx('tracks', 'readwrite', s => { s.put(track); });
  }

  // Entfernt den Titel auch aus allen Wiedergabelisten
  async function deleteTracks(ids) {
    const remove = new Set(ids);
    const playlists = await listPlaylists();
    await tx(['tracks', 'blobs', 'playlists'], 'readwrite', (tracks, blobs, pls) => {
      ids.forEach(id => { tracks.delete(id); blobs.delete(id); });
      playlists.forEach(pl => {
        const kept = pl.trackIds.filter(id => !remove.has(id));
        if (kept.length !== pl.trackIds.length) pls.put({ ...pl, trackIds: kept });
      });
    });
  }

  async function listPlaylists() {
    const all = await tx('playlists', 'readonly', s => reqValue(s.getAll()));
    return (await all).sort((a, b) => a.createdAt - b.createdAt);
  }

  async function createPlaylist(name) {
    const pl = { id: newId(), name, trackIds: [], createdAt: Date.now() };
    await tx('playlists', 'readwrite', s => { s.put(pl); });
    return pl;
  }

  async function savePlaylist(pl) {
    await tx('playlists', 'readwrite', s => { s.put(pl); });
  }

  async function deletePlaylist(id) {
    await tx('playlists', 'readwrite', s => { s.delete(id); });
  }

  // Bittet den Browser, die Daten nicht automatisch zu löschen, wenn Speicher knapp wird
  async function requestPersistence() {
    try {
      if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
        return await navigator.storage.persist();
      }
      return navigator.storage ? await navigator.storage.persisted() : false;
    } catch (e) {
      return false;
    }
  }

  async function storageEstimate() {
    try {
      if (navigator.storage && navigator.storage.estimate) return await navigator.storage.estimate();
    } catch (e) { /* nicht verfügbar */ }
    return null;
  }

  // Andere Tabs (z. B. Editor ↔ Player) über Änderungen informieren
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('audiocut-library') : null;
  function notifyChange() { if (channel) channel.postMessage('changed'); }
  function onChange(fn) { if (channel) channel.addEventListener('message', fn); }

  window.AudioLibrary = {
    isMediaFile, addFiles, listTracks, getBlob, updateTrack, deleteTracks,
    listPlaylists, createPlaylist, savePlaylist, deletePlaylist,
    requestPersistence, storageEstimate, notifyChange, onChange
  };
})();
