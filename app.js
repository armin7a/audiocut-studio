/**
 * AudioCut Studio – App-Funktionen für Editor und Player
 * - Offline-Betrieb (Service Worker registrieren)
 * - „Als App installieren“-Button (#btnInstall), auf dem iPhone mit Anleitung
 * - Hinweis, wenn keine Internetverbindung besteht
 */
(() => {
  'use strict';

  // Kleiner eigener Hinweis-Balken (unabhängig vom Seiten-Design)
  let note = null, noteTimer = 0;
  function showNote(text, { sticky = false } = {}) {
    if (!note) {
      note = document.createElement('div');
      note.setAttribute('role', 'status');
      note.style.cssText = [
        'position:fixed', 'left:50%', 'top:calc(12px + env(safe-area-inset-top))', 'transform:translateX(-50%)',
        'z-index:90', 'max-width:calc(100vw - 32px)', 'padding:9px 16px', 'border-radius:999px',
        'background:rgba(20,29,42,0.88)', 'border:1px solid rgba(255,255,255,0.55)', 'color:#fff',
        'font:600 12px/1.4 -apple-system,BlinkMacSystemFont,system-ui,sans-serif', 'text-align:center',
        'box-shadow:0 10px 30px rgba(15,23,42,0.35)', 'backdrop-filter:blur(16px)', '-webkit-backdrop-filter:blur(16px)'
      ].join(';');
      document.body.appendChild(note);
    }
    note.textContent = text;
    note.hidden = false;
    clearTimeout(noteTimer);
    if (!sticky) noteTimer = setTimeout(() => { note.hidden = true; }, 6000);
  }
  function hideNote() { if (note) note.hidden = true; }

  // ---------------------------------------------------------------------
  // Offline-Betrieb
  // ---------------------------------------------------------------------
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', async () => {
      try {
        const firstInstall = !navigator.serviceWorker.controller;
        const reg = await navigator.serviceWorker.register('./sw.js');
        if (firstInstall) {
          const sw = reg.installing || reg.waiting || reg.active;
          const announce = () => {
            if (localStorage.getItem('audiocut-offline-ready')) return;
            localStorage.setItem('audiocut-offline-ready', '1');
            showNote('✓ AudioCut ist jetzt offline verfügbar – auch ohne Internet nutzbar.');
          };
          if (sw && sw.state === 'activated') announce();
          else if (sw) sw.addEventListener('statechange', () => { if (sw.state === 'activated') announce(); });
        }
      } catch (err) {
        console.warn('Offline-Modus nicht verfügbar:', err);
      }
    });
  }

  function updateOnline() {
    if (navigator.onLine) {
      if (note && note.dataset.offline) { delete note.dataset.offline; hideNote(); }
    } else {
      showNote('Offline – Editor und Player laufen aus dem Speicher, deine Lieder sind lokal.', { sticky: true });
      note.dataset.offline = '1';
    }
  }
  window.addEventListener('online', updateOnline);
  window.addEventListener('offline', updateOnline);
  if (!navigator.onLine) window.addEventListener('DOMContentLoaded', updateOnline);

  // ---------------------------------------------------------------------
  // Als App installieren
  // ---------------------------------------------------------------------
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let installEvent = null;

  function installButton() { return document.getElementById('btnInstall'); }

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    installEvent = e;
    const b = installButton();
    if (b) b.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    installEvent = null;
    const b = installButton();
    if (b) b.hidden = true;
    showNote('✓ AudioCut wurde als App installiert.');
  });

  document.addEventListener('DOMContentLoaded', () => {
    const b = installButton();
    if (!b) return;
    // iPhone/iPad: kein Installations-Dialog, nur der Weg über „Teilen“
    if (isIOS && !standalone) b.hidden = false;
    b.addEventListener('click', async () => {
      if (installEvent) {
        installEvent.prompt();
        try { await installEvent.userChoice; } catch (e) { /* abgebrochen */ }
        installEvent = null;
        b.hidden = true;
      } else if (isIOS) {
        showNote('In Safari unten auf „Teilen“ (□↑) tippen, dann „Zum Home-Bildschirm“.', { sticky: false });
      }
    });
  });
})();
