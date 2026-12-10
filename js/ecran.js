// Écran de test : reçoit les micros, synchronise les horloges, trace les notes, mesure la latence.
import { freqToMidi, midiToName, now } from './pitch.js';

const $ = (id) => document.getElementById(id);

const COULEURS = [
  { nom: 'Rouge', hex: '#FF3B5C' },
  { nom: 'Bleu', hex: '#2E9BFF' },
  { nom: 'Vert', hex: '#2EE68A' },
  { nom: 'Jaune', hex: '#FFD23F' },
];
const FENETRE_GRAPHE_MS = 8000;
const MIDI_BAS = 40, MIDI_HAUT = 88; // Mi2 → Mi6

// micros : par appareil → { slot, name, conn, offset, rtt, samples[], pings[], last }
const micros = new Map();
let peer = null;

// ---------- Connexion ----------
function demarrerPeer() {
  let id = localStorage.getItem('lk-ecran-id');
  if (!id) {
    id = 'lilis-' + Math.random().toString(36).slice(2, 8);
    localStorage.setItem('lk-ecran-id', id);
  }
  peer = new Peer(id);
  peer.on('open', (pid) => {
    $('etat-ecran').textContent = 'Prêt : en attente des micros';
    $('etat-ecran').classList.add('ok');
    afficherQr(pid);
  });
  peer.on('error', (e) => {
    console.error(e);
    if (e.type === 'unavailable-id') {
      localStorage.removeItem('lk-ecran-id');
      peer.destroy();
      setTimeout(demarrerPeer, 500);
    } else {
      $('etat-ecran').textContent = 'Erreur réseau : ' + e.type;
      $('etat-ecran').classList.remove('ok');
    }
  });
  peer.on('disconnected', () => { try { peer.reconnect(); } catch (e) { /* ignoré */ } });
  peer.on('connection', accueillir);
}

function afficherQr(pid) {
  const url = new URL('../', location.href);
  url.search = '?ecran=' + encodeURIComponent(pid);
  const qr = qrcode(0, 'M');
  qr.addData(url.toString());
  qr.make();
  $('qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  $('lien').textContent = url.toString();
}

function accueillir(conn) {
  let micro = null;
  conn.on('data', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      micro = enregistrer(conn, msg);
    } else if (!micro) {
      return;
    } else if (msg.type === 'p') {
      recevoirMesure(micro, msg);
    } else if (msg.type === 'pong') {
      recevoirPong(micro, msg);
    }
  });
  conn.on('close', () => {
    if (micro && micro.conn === conn) { micro.conn = null; rendreMicros(); }
  });
}

function enregistrer(conn, msg) {
  const device = String(msg.device || conn.peer);
  let micro = micros.get(device);
  if (!micro) {
    const pris = new Set([...micros.values()].map((m) => m.slot));
    let slot = [0, 1, 2, 3].find((s) => !pris.has(s));
    if (slot === undefined) {
      // Réutilise la place d'un micro déconnecté
      const libre = [...micros].find(([, m]) => !m.conn);
      if (libre) { micros.delete(libre[0]); slot = libre[1].slot; }
    }
    if (slot === undefined) { conn.send({ type: 'full' }); return null; }
    micro = { slot, samples: [], pings: [], offset: 0, rtt: null, synced: false, last: null, latence: [] };
    micros.set(device, micro);
  }
  micro.conn = conn;
  micro.name = String(msg.name || 'Invité').slice(0, 16);
  const c = COULEURS[micro.slot];
  conn.send({ type: 'welcome', slot: micro.slot, color: c.hex, colorName: c.nom });
  rendreMicros();
  return micro;
}

// ---------- Synchronisation des horloges ----------
let pingId = 0;
setInterval(() => {
  for (const m of micros.values()) {
    if (m.conn && m.conn.open) m.conn.send({ type: 'ping', id: ++pingId, t0: now() });
  }
}, 500);

function recevoirPong(micro, msg) {
  const t3 = now();
  const rtt = t3 - msg.t0;
  const offset = msg.t1 - (msg.t0 + t3) / 2; // horloge téléphone - horloge écran
  micro.pings.push({ rtt, offset });
  if (micro.pings.length > 30) micro.pings.shift();
  // On garde l'estimation des échanges les plus rapides (les moins perturbés)
  const tri = [...micro.pings].sort((a, b) => a.rtt - b.rtt).slice(0, 5);
  micro.offset = tri.reduce((s, p) => s + p.offset, 0) / tri.length;
  micro.rtt = tri[0].rtt;
  micro.synced = micro.pings.length >= 3;
}

function recevoirMesure(micro, msg) {
  const t = msg.t - micro.offset; // temps du téléphone → temps de l'écran
  micro.samples.push({ t, f: msg.f, c: msg.c, v: msg.v, recu: now() });
  const limite = now() - FENETRE_GRAPHE_MS - 1000;
  while (micro.samples.length && micro.samples[0].t < limite) micro.samples.shift();
  micro.last = msg;
  micro.retardReseau = now() - t;
  detecterBip(micro, t, msg.f);
}

// ---------- Cartes des micros ----------
function rendreMicros() {
  const zone = $('micros');
  zone.innerHTML = '';
  const tries = [...micros.values()].sort((a, b) => a.slot - b.slot);
  if (!tries.length) {
    zone.innerHTML = '<p class="vide">Aucun micro pour l\'instant. Scanne le QR code avec un téléphone.</p>';
    return;
  }
  for (const m of tries) {
    const c = COULEURS[m.slot];
    const carte = document.createElement('div');
    carte.className = 'carte' + (m.conn ? '' : ' hors-ligne');
    carte.style.setProperty('--couleur', c.hex);
    carte.innerHTML = `
      <div class="carte-tete"><span class="pastille"></span>🎤 ${c.nom} — <strong></strong></div>
      <div class="carte-note" data-r="note">–</div>
      <div class="carte-infos" data-r="infos"></div>`;
    carte.querySelector('strong').textContent = m.name;
    m.carte = carte;
    zone.appendChild(carte);
  }
}

function majCartes() {
  for (const m of micros.values()) {
    if (!m.carte) continue;
    const f = m.last && m.last.f;
    m.carte.querySelector('[data-r=note]').textContent = f ? midiToName(freqToMidi(f)) + ' · ' + Math.round(f) + ' Hz' : '–';
    const infos = [];
    infos.push(m.conn ? (m.synced ? 'synchronisé' : 'synchronisation…') : 'déconnecté');
    if (m.rtt != null) infos.push('aller-retour ' + Math.round(m.rtt) + ' ms');
    if (m.retardReseau != null && m.conn) infos.push('retard reçu ' + Math.round(m.retardReseau) + ' ms');
    if (m.latenceMediane != null) infos.push('<b>latence bip ' + Math.round(m.latenceMediane) + ' ms</b>');
    m.carte.querySelector('[data-r=infos]').innerHTML = infos.join(' · ');
  }
}
setInterval(majCartes, 200);

// ---------- Graphe défilant ----------
const canvas = $('graphe');
const g = canvas.getContext('2d');
function dimensionner() {
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.round(r.width * devicePixelRatio);
  canvas.height = Math.round(r.height * devicePixelRatio);
}
addEventListener('resize', dimensionner);
dimensionner();

function y(midi, h) {
  return h - ((midi - MIDI_BAS) / (MIDI_HAUT - MIDI_BAS)) * h;
}

function dessiner() {
  const w = canvas.width, h = canvas.height;
  const fin = now();
  const debut = fin - FENETRE_GRAPHE_MS;
  g.clearRect(0, 0, w, h);
  // Lignes des Do et La
  g.font = `${12 * devicePixelRatio}px system-ui, sans-serif`;
  for (let m = MIDI_BAS; m <= MIDI_HAUT; m++) {
    const n = m % 12;
    if (n !== 0 && n !== 9) continue;
    const yy = y(m, h);
    g.strokeStyle = n === 0 ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.07)';
    g.beginPath(); g.moveTo(0, yy); g.lineTo(w, yy); g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.45)';
    g.fillText(midiToName(m), 6 * devicePixelRatio, yy - 4 * devicePixelRatio);
  }
  // Bips de test
  for (const b of bips) {
    if (b.t < debut) continue;
    const x = ((b.t - debut) / FENETRE_GRAPHE_MS) * w;
    g.strokeStyle = 'rgba(255,210,63,0.8)';
    g.setLineDash([6, 6]);
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
    g.setLineDash([]);
  }
  // Voix de chaque micro
  for (const m of micros.values()) {
    const c = COULEURS[m.slot].hex;
    g.fillStyle = c;
    g.shadowColor = c;
    g.shadowBlur = 8 * devicePixelRatio;
    for (const s of m.samples) {
      if (!s.f || s.t < debut) continue;
      const x = ((s.t - debut) / FENETRE_GRAPHE_MS) * w;
      const yy = y(freqToMidi(s.f), h);
      g.beginPath(); g.arc(x, yy, 3.5 * devicePixelRatio, 0, Math.PI * 2); g.fill();
    }
    g.shadowBlur = 0;
  }
  requestAnimationFrame(dessiner);
}
requestAnimationFrame(dessiner);

// ---------- Mesure de latence par bips ----------
// L'écran joue un bip à 880 Hz ; on mesure quand le téléphone l'entend (horloges synchronisées).
let actx = null;
const bips = [];
const FREQ_BIP = 880;

function contexteAudio() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  actx.resume();
  return actx;
}

function jouerSon(freq, quandCtx, duree) {
  const ctx = contexteAudio();
  const o = ctx.createOscillator();
  const gain = ctx.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  gain.gain.setValueAtTime(0, quandCtx);
  gain.gain.linearRampToValueAtTime(0.6, quandCtx + 0.005);
  gain.gain.setValueAtTime(0.6, quandCtx + duree - 0.02);
  gain.gain.linearRampToValueAtTime(0, quandCtx + duree);
  o.connect(gain).connect(ctx.destination);
  o.start(quandCtx);
  o.stop(quandCtx + duree + 0.01);
}

// Convertit un temps du contexte audio en temps "horloge commune"
function tempsCtxVersHorloge(tCtx) {
  const ts = actx.getOutputTimestamp ? actx.getOutputTimestamp() : null;
  if (ts && ts.performanceTime) {
    return performance.timeOrigin + ts.performanceTime + (tCtx - ts.contextTime) * 1000;
  }
  return now() + (tCtx - actx.currentTime) * 1000;
}

function detecterBip(micro, t, f) {
  if (!f) return;
  const ecart = Math.abs(freqToMidi(f) - freqToMidi(FREQ_BIP));
  if (ecart > 0.7) return;
  const b = bips.find((x) => t >= x.t - 50 && t <= x.t + 1000 && !x.entendu.has(micro));
  if (!b) return;
  b.entendu.add(micro);
  micro.latence.push(t - b.t);
  const tri = [...micro.latence].sort((a, c) => a - c);
  micro.latenceMediane = tri[Math.floor(tri.length / 2)];
}

$('btn-latence').addEventListener('click', () => {
  const ctx = contexteAudio();
  for (const m of micros.values()) { m.latence = []; m.latenceMediane = null; }
  bips.length = 0;
  $('resultat-latence').textContent = 'Approche les téléphones du haut-parleur… Bips en cours.';
  const t0 = ctx.currentTime + 0.5;
  for (let i = 0; i < 5; i++) {
    const quand = t0 + i * 1.2;
    jouerSon(FREQ_BIP, quand, 0.25);
    bips.push({ t: tempsCtxVersHorloge(quand), entendu: new Set() });
  }
  setTimeout(() => {
    const lignes = [...micros.values()].map((m) => {
      const nom = COULEURS[m.slot].nom + ' (' + m.name + ')';
      return m.latenceMediane != null
        ? `${nom} : ${Math.round(m.latenceMediane)} ms (${m.latence.length}/5 bips entendus)`
        : `${nom} : aucun bip entendu`;
    });
    $('resultat-latence').textContent = lignes.length ? lignes.join(' — ') : 'Aucun micro connecté.';
  }, 7500);
});

$('btn-la').addEventListener('click', () => {
  const ctx = contexteAudio();
  jouerSon(440, ctx.currentTime + 0.05, 2);
});

// Gamme de Do majeur (Do4 → Do5) : le téléphone doit afficher les mêmes notes
$('btn-gamme').addEventListener('click', () => {
  const ctx = contexteAudio();
  const gamme = [60, 62, 64, 65, 67, 69, 71, 72];
  const t0 = ctx.currentTime + 0.1;
  gamme.forEach((m, i) => {
    jouerSon(440 * Math.pow(2, (m - 69) / 12), t0 + i * 0.8, 0.7);
    setTimeout(() => { $('note-jouee').textContent = 'Joué : ' + midiToName(m); }, 100 + i * 800);
  });
  setTimeout(() => { $('note-jouee').textContent = ''; }, 100 + gamme.length * 800);
});

rendreMicros();
demarrerPeer();
