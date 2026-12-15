/**
 * AudioCut Studio – Cover-Bilder
 * Liest eingebettete Cover aus Audiodateien (MP3/ID3, M4A/MP4, FLAC, OGG/Opus, WAV),
 * erzeugt bei Videos ein Standbild und verkleinert Bilder für die Bibliothek.
 * Alles passiert lokal im Browser.
 */
(() => {
  'use strict';

  const MAX_SIDE = 512;
  const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
  const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)$/i;

  const isImageFile = f => /^image\//.test(f.type) || IMAGE_EXT.test(f.name);
  const isVideoFile = f => /^video\//.test(f.type) || VIDEO_EXT.test(f.name || '');

  // ---------------------------------------------------------------------
  // Byte-Hilfen
  // ---------------------------------------------------------------------
  async function readBytes(blob, start, end) {
    start = Math.max(0, start);
    end = Math.min(blob.size, end);
    if (end <= start) return new Uint8Array(0);
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }
  function ascii(b, s, e) {
    let out = '';
    for (let i = s; i < e && i < b.length; i++) out += String.fromCharCode(b[i]);
    return out;
  }
  const be32 = (b, p) => ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
  const le32 = (b, p) => (b[p] + (b[p + 1] << 8) + (b[p + 2] << 16) + ((b[p + 3] << 24) >>> 0));
  const syncsafe = (b, p) => ((b[p] & 0x7f) << 21) | ((b[p + 1] & 0x7f) << 14) | ((b[p + 2] & 0x7f) << 7) | (b[p + 3] & 0x7f);

  // ID3-Unsynchronisation rückgängig machen (0xFF 0x00 → 0xFF)
  function unsync(b) {
    const out = new Uint8Array(b.length);
    let n = 0;
    for (let i = 0; i < b.length; i++) {
      out[n++] = b[i];
      if (b[i] === 0xff && b[i + 1] === 0x00) i++;
    }
    return out.subarray(0, n);
  }

  function mimeOf(raw) {
    const m = (raw || '').toLowerCase().trim();
    if (m.includes('png')) return 'image/png';
    if (m.includes('webp')) return 'image/webp';
    if (m.includes('gif')) return 'image/gif';
    if (m.includes('bmp')) return 'image/bmp';
    return 'image/jpeg';
  }

  // Bevorzugt Bildtyp 3 (Vorderseite), sonst das erste Bild
  function pick(best, cand) {
    if (!cand || !cand.data || cand.data.length < 64) return best;
    if (!best) return cand;
    return best.type !== 3 && cand.type === 3 ? cand : best;
  }
  const toBlob = pic => (pic ? new Blob([pic.data], { type: pic.mime }) : null);

  // ---------------------------------------------------------------------
  // MP3 & Co.: ID3v2.2 / 2.3 / 2.4
  // ---------------------------------------------------------------------
  async function coverFromId3(blob, offset) {
    const h = await readBytes(blob, offset, offset + 10);
    if (ascii(h, 0, 3) !== 'ID3') return null;
    const ver = h[3], flags = h[5];
    if (ver < 2 || ver > 4) return null;
    let b = await readBytes(blob, offset + 10, offset + 10 + syncsafe(h, 6));
    if (ver < 4 && (flags & 0x80)) b = unsync(b);

    let p = 0;
    if (flags & 0x40) p = ver === 3 ? 4 + be32(b, 0) : ver === 4 ? syncsafe(b, 0) : 0;
    const idLen = ver === 2 ? 3 : 4, hdrLen = ver === 2 ? 6 : 10;
    let best = null;

    while (p + hdrLen <= b.length) {
      const id = ascii(b, p, p + idLen);
      if (!/^[A-Z0-9]+$/.test(id)) break;
      const size = ver === 2 ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5]
        : ver === 4 ? syncsafe(b, p + 4) : be32(b, p + 4);
      const f2 = ver >= 3 ? b[p + 9] : 0;
      let data = b.subarray(p + hdrLen, p + hdrLen + size);
      p += hdrLen + size;
      if (id !== 'APIC' && id !== 'PIC') continue;

      // Komprimierte oder verschlüsselte Frames überspringen
      if (ver === 3 && (f2 & 0xc0)) continue;
      if (ver === 4) {
        if (f2 & 0x0c) continue;
        let skip = 0;
        if (f2 & 0x40) skip += 1;   // Gruppierung
        if (f2 & 0x01) skip += 4;   // Längenangabe
        data = data.subarray(skip);
        if (f2 & 0x02) data = unsync(data);
      }
      if (data.length < 8) continue;

      const enc = data[0];
      let q, mime;
      if (id === 'PIC') {
        mime = mimeOf(ascii(data, 1, 4));
        q = 4;
      } else {
        const z = data.indexOf(0, 1);
        if (z < 0) continue;
        const raw = ascii(data, 1, z);
        if (raw === '-->') continue;   // nur ein Link, kein Bild
        mime = mimeOf(raw);
        q = z + 1;
      }
      const type = data[q++];
      // Beschreibung überspringen (UTF-16 endet mit zwei Nullbytes)
      if (enc === 1 || enc === 2) {
        while (q + 1 < data.length && !(data[q] === 0 && data[q + 1] === 0)) q += 2;
        q += 2;
      } else {
        while (q < data.length && data[q] !== 0) q++;
        q += 1;
      }
      best = pick(best, { type, mime, data: data.slice(q) });
    }
    return toBlob(best);
  }

  // ---------------------------------------------------------------------
  // FLAC: METADATA_BLOCK_PICTURE (auch in OGG als Base64)
  // ---------------------------------------------------------------------
  function parseFlacPicture(d) {
    if (d.length < 32) return null;
    let p = 0;
    const type = be32(d, p); p += 4;
    const mlen = be32(d, p); p += 4;
    const mime = mimeOf(ascii(d, p, p + mlen)); p += mlen;
    const dlen = be32(d, p); p += 4 + dlen;
    p += 16;
    const len = be32(d, p); p += 4;
    if (p + len > d.length) return null;
    return { type, mime, data: d.slice(p, p + len) };
  }

  async function coverFromFlac(blob) {
    let off = 4, best = null;
    for (let guard = 0; guard < 256 && off + 4 <= blob.size; guard++) {
      const h = await readBytes(blob, off, off + 4);
      const last = h[0] & 0x80, type = h[0] & 0x7f, len = (h[1] << 16) | (h[2] << 8) | h[3];
      if (type === 6) {
        best = pick(best, parseFlacPicture(await readBytes(blob, off + 4, off + 4 + len)));
        if (best && best.type === 3) break;
      }
      off += 4 + len;
      if (last) break;
    }
    return toBlob(best);
  }

  // ---------------------------------------------------------------------
  // OGG Vorbis / Opus: Kommentar-Paket mit METADATA_BLOCK_PICTURE
  // ---------------------------------------------------------------------
  async function coverFromOgg(blob) {
    const b = await readBytes(blob, 0, 16 * 1024 * 1024);
    const packets = [];
    let chunks = [], p = 0;
    while (p + 27 <= b.length && ascii(b, p, p + 4) === 'OggS' && packets.length < 2) {
      const nseg = b[p + 26];
      let q = p + 27 + nseg;
      for (let i = 0; i < nseg; i++) {
        const len = b[p + 27 + i];
        chunks.push(b.subarray(q, q + len));
        q += len;
        if (len < 255) {
          const total = chunks.reduce((s, c) => s + c.length, 0);
          const pkt = new Uint8Array(total);
          let o = 0;
          chunks.forEach(c => { pkt.set(c, o); o += c.length; });
          packets.push(pkt);
          chunks = [];
          if (packets.length === 2) break;
        }
      }
      p = q;
    }
    const c = packets[1];
    if (!c) return null;
    let q;
    if (ascii(c, 0, 7) === '\x03vorbis') q = 7;
    else if (ascii(c, 0, 8) === 'OpusTags') q = 8;
    else return null;

    q += 4 + le32(c, q);              // Hersteller
    const count = le32(c, q); q += 4;
    let best = null;
    for (let i = 0; i < count && q + 4 <= c.length; i++) {
      const len = le32(c, q); q += 4;
      const key = ascii(c, q, Math.min(q + 24, q + len)).toUpperCase();
      if (key.startsWith('METADATA_BLOCK_PICTURE=')) {
        try {
          const bin = atob(ascii(c, q + 23, q + len));
          const bytes = new Uint8Array(bin.length);
          for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
          best = pick(best, parseFlacPicture(bytes));
        } catch (e) { /* ungültiges Base64 */ }
      }
      q += len;
    }
    return toBlob(best);
  }

  // ---------------------------------------------------------------------
  // WAV: ID3-Chunk im RIFF-Container
  // ---------------------------------------------------------------------
  async function coverFromRiff(blob) {
    let off = 12;
    for (let guard = 0; guard < 512 && off + 8 <= blob.size; guard++) {
      const h = await readBytes(blob, off, off + 8);
      const id = ascii(h, 0, 4).toLowerCase(), size = le32(h, 4);
      if (id === 'id3 ') return coverFromId3(blob, off + 8);
      off += 8 + size + (size & 1);
    }
    return null;
  }

  // ---------------------------------------------------------------------
  // M4A / MP4: moov › udta › meta › ilst › covr › data
  // ---------------------------------------------------------------------
  function* atoms(b, start, end) {
    let p = start;
    while (p + 8 <= end) {
      let size = be32(b, p), hdr = 8;
      const type = ascii(b, p + 4, p + 8);
      if (size === 1) { size = be32(b, p + 8) * 4294967296 + be32(b, p + 12); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) return;
      yield { type, s: p + hdr, e: p + size };
      p += size;
    }
  }
  const child = (b, box, type) => { for (const a of atoms(b, box.s, box.e)) if (a.type === type) return a; return null; };

  function covrFromMeta(b, meta) {
    // 'meta' ist meist eine FullBox (4 Byte Version/Flags), bei QuickTime nicht
    const s = ascii(b, meta.s + 4, meta.s + 8) === 'hdlr' ? meta.s : meta.s + 4;
    const ilst = child(b, { s, e: meta.e }, 'ilst');
    const covr = ilst && child(b, ilst, 'covr');
    if (!covr) return null;
    for (const d of atoms(b, covr.s, covr.e)) {
      if (d.type !== 'data' || d.e - d.s <= 8) continue;
      const kind = be32(b, d.s) & 0xffffff;
      const mime = kind === 14 ? 'image/png' : kind === 27 ? 'image/bmp' : 'image/jpeg';
      return new Blob([b.slice(d.s + 8, d.e)], { type: mime });
    }
    return null;
  }

  async function coverFromMp4(blob) {
    let off = 0;
    for (let guard = 0; guard < 64 && off + 8 <= blob.size; guard++) {
      const h = await readBytes(blob, off, off + 16);
      let size = be32(h, 0), hdr = 8;
      if (size === 1) { size = be32(h, 8) * 4294967296 + be32(h, 12); hdr = 16; }
      else if (size === 0) size = blob.size - off;
      if (size < hdr) return null;
      if (ascii(h, 4, 8) === 'moov') {
        if (size > 96 * 1024 * 1024) return null;
        const b = await readBytes(blob, off + hdr, off + size);
        const moov = { s: 0, e: b.length };
        const udta = child(b, moov, 'udta');
        const meta = (udta && child(b, udta, 'meta')) || child(b, moov, 'meta');
        return meta ? covrFromMeta(b, meta) : null;
      }
      off += size;
    }
    return null;
  }

  /** Eingebettetes Cover einer Audio-/Videodatei oder null */
  async function extractEmbedded(blob) {
    try {
      const h = await readBytes(blob, 0, 12);
      if (ascii(h, 0, 3) === 'ID3') return await coverFromId3(blob, 0);
      const magic = ascii(h, 0, 4);
      if (magic === 'fLaC') return await coverFromFlac(blob);
      if (magic === 'OggS') return await coverFromOgg(blob);
      if (magic === 'RIFF' && ascii(h, 8, 12) === 'WAVE') return await coverFromRiff(blob);
      if (ascii(h, 4, 8) === 'ftyp') return await coverFromMp4(blob);
    } catch (e) {
      console.warn('Cover konnte nicht gelesen werden:', e);
    }
    return null;
  }

  // ---------------------------------------------------------------------
  // Bilder laden, verkleinern, Video-Standbild
  // ---------------------------------------------------------------------
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Bild nicht lesbar')); };
      img.src = url;
    });
  }

  function canvasToJpeg(canvas) {
    return new Promise(resolve => canvas.toBlob(b => resolve(b), 'image/jpeg', 0.86));
  }

  /** Quadratisch zuschneiden und auf max. 512 px verkleinern (JPEG). null, wenn kein gültiges Bild. */
  async function normalize(blob) {
    if (!blob || !blob.size) return null;
    try {
      const img = await loadImage(blob);
      const w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h) return null;
      const side = Math.min(w, h), out = Math.min(MAX_SIDE, side);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = out;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, out, out);
      return await canvasToJpeg(canvas);
    } catch (e) {
      return null;
    }
  }

  /** Standbild aus einem Video (bei ca. 10 % der Länge, höchstens 5 s) */
  function videoFrame(blob) {
    return new Promise(resolve => {
      const v = document.createElement('video');
      const url = URL.createObjectURL(blob);
      let done = false;
      const finish = result => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        v.removeAttribute('src');
        v.load();
        URL.revokeObjectURL(url);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 10000);
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.onloadedmetadata = () => {
        if (!v.videoWidth) { finish(null); return; }
        v.currentTime = Math.min(5, (isFinite(v.duration) ? v.duration : 0) * 0.1);
      };
      v.onseeked = async () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = v.videoWidth;
          canvas.height = v.videoHeight;
          canvas.getContext('2d').drawImage(v, 0, 0);
          finish(await canvasToJpeg(canvas));
        } catch (e) {
          finish(null);
        }
      };
      v.onerror = () => finish(null);
      v.src = url;
    });
  }

  /**
   * Bestes Cover für eine Datei: eingebettet → Video-Standbild.
   * Liefert { blob, source } mit verkleinertem JPEG oder null.
   */
  async function coverForFile(file) {
    const embedded = await normalize(await extractEmbedded(file));
    if (embedded) return { blob: embedded, source: 'embedded' };
    if (isVideoFile(file)) {
      const frame = await normalize(await videoFrame(file));
      if (frame) return { blob: frame, source: 'video' };
    }
    return null;
  }

  // Bild im Ordner, das am ehesten das Cover ist
  const COVER_NAME = /^(cover|folder|front|album|albumart|artwork)\b/i;
  function pickFolderImage(images) {
    return images.find(f => COVER_NAME.test(f.name)) || images[0] || null;
  }

  window.AudioCovers = { isImageFile, extractEmbedded, normalize, videoFrame, coverForFile, pickFolderImage };
})();
