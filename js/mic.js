// Page micro (téléphone) : capte la voix, calcule la note, l'envoie à l'écran par WebRTC.
import { createPitchDetector, freqToMidi, midiToName, rmsDb, now } from './pitch.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const ecranId = params.get('ecran');

const SEUIL_DB = -45;       // en dessous : silence
const CLARTE_MIN = 0.8;     // en dessous : pas une note nette
const INTERVALLE_MS = 30;   // ~33 mesures par seconde
const TAILLE_FENETRE = 2048;

let conn = null;
let peer = null;
let wakeLock = null;
let audio = null;
let timer = null;

// Identifiant stable du téléphone, pour retrouver sa couleur après une reconnexion
let appareilId = localStorage.getItem('lk-appareil');
if (!appareilId) {
  appareilId = Math.random().toString(36).slice(2, 10);
  localStorage.setItem('lk-appareil', appareilId);
}

$('pseudo').value = localStorage.getItem('lk-pseudo') || '';
if (!ecranId) {
  $('msg').textContent = "Scanne le QR code affiché sur l'écran du karaoké.";
  $('btn-go').disabled = true;
}

$('btn-go').addEventListener('click', demarrer);

// ---------- Selfie et profil ----------
// Le selfie est réduit à 240 px (JPEG) puis gardé sur le téléphone et envoyé à l'écran.
let photoEnvoyee = false;
function afficherSelfie() {
  const photo = localStorage.getItem('lk-selfie');
  for (const el of [$('btn-selfie'), $('avatar-micro')]) {
    el.style.backgroundImage = photo ? `url("${photo}")` : '';
    el.classList.toggle('avec-photo', !!photo);
  }
  $('avatar-micro').classList.toggle('cache', !photo);
}
afficherSelfie();
$('btn-selfie').addEventListener('click', () => $('fichier-selfie').click());
$('btn-selfie2').addEventListener('click', () => $('fichier-selfie').click());
$('fichier-selfie').addEventListener('change', async () => {
  const f = $('fichier-selfie').files[0];
  if (!f) return;
  try {
    const img = await createImageBitmap(f);
    const cote = Math.min(img.width, img.height);
    const c = document.createElement('canvas');
    c.width = c.height = 240;
    c.getContext('2d').drawImage(img, (img.width - cote) / 2, (img.height - cote) / 2, cote, cote, 0, 0, 240, 240);
    localStorage.setItem('lk-selfie', c.toDataURL('image/jpeg', 0.8));
    afficherSelfie();
    photoEnvoyee = false;
    envoyerPhoto();
  } catch (e) { console.error(e); }
  $('fichier-selfie').value = '';
});
// La liaison n'est pas garantie : on renvoie la photo jusqu'à ce que l'écran confirme
function envoyerPhoto(essai = 0) {
  const photo = localStorage.getItem('lk-selfie');
  if (!photo || photoEnvoyee || !conn || !conn.open || essai > 6) return;
  envoyer({ type: 'photo', data: photo });
  setTimeout(() => envoyerPhoto(essai + 1), 2000);
}
const modeProfil = () => localStorage.getItem('lk-profil') === 'profil';
function afficherProfil() {
  document.querySelectorAll('[data-profil]').forEach((b) => b.classList.toggle('choisi', (b.dataset.profil === 'profil') === modeProfil()));
}
afficherProfil();
document.querySelectorAll('[data-profil]').forEach((b) => b.addEventListener('click', () => {
  localStorage.setItem('lk-profil', b.dataset.profil);
  afficherProfil();
}));
const bonjour = () => ({ type: 'hello', name: localStorage.getItem('lk-pseudo'), device: appareilId, profil: modeProfil() });

// Boutons de la télécommande : réagissent dès l'appui (pas d'attente du « clic »)
document.querySelectorAll('.tele, .tele-pause').forEach((b) => {
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    b.classList.add('appui');
    setTimeout(() => b.classList.remove('appui'), 150);
    if (navigator.vibrate) navigator.vibrate(12);
    envoyer({ type: 'cmd', k: b.dataset.k });
  });
});
$('pseudo').addEventListener('keydown', (e) => { if (e.key === 'Enter') demarrer(); });
$('btn-pseudo').addEventListener('click', () => {
  const p = prompt('Ton nouveau pseudo', localStorage.getItem('lk-pseudo') || '');
  if (p && p.trim()) {
    const pseudo = p.trim().slice(0, 16);
    localStorage.setItem('lk-pseudo', pseudo);
    $('pseudo-affiche').textContent = pseudo;
    envoyer(bonjour());
  }
});

async function demarrer() {
  const pseudo = $('pseudo').value.trim().slice(0, 16);
  if (!pseudo) { $('msg').textContent = 'Choisis un pseudo 🙂'; $('pseudo').focus(); return; }
  localStorage.setItem('lk-pseudo', pseudo);
  $('btn-go').disabled = true;
  $('msg').textContent = 'Autorise le micro…';

  try {
    await demarrerAudio();
  } catch (e) {
    console.error(e);
    $('msg').textContent = "Impossible d'utiliser le micro. Autorise-le dans les réglages du navigateur, puis recharge la page.";
    $('btn-go').disabled = false;
    return;
  }

  $('ecran-pseudo').classList.add('cache');
  $('ecran-micro').classList.remove('cache');
  $('pseudo-affiche').textContent = pseudo;
  garderEcranAllume();
  connecter();
}

async function demarrerAudio() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = TAILLE_FENETRE;
  source.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const detect = createPitchDetector(ctx.sampleRate);
  // Décalage : le centre de la fenêtre analysée est dans le passé
  const retardFenetreMs = (TAILLE_FENETRE / 2 / ctx.sampleRate) * 1000;
  audio = { ctx, analyser, buf, detect, retardFenetreMs, stream };

  timer = setInterval(mesurer, INTERVALLE_MS);
}

function mesurer() {
  const { analyser, buf, detect, retardFenetreMs, ctx } = audio;
  if (ctx.state !== 'running') ctx.resume();
  analyser.getFloatTimeDomainData(buf);
  const t = now() - retardFenetreMs;
  const v = rmsDb(buf);
  let f = 0, c = 0;
  if (v > SEUIL_DB) {
    const r = detect(buf);
    if (r.clarity >= CLARTE_MIN && r.freq > 0) { f = r.freq; c = r.clarity; }
  }
  afficher(f, v);
  envoyer({ type: 'p', t, f: Math.round(f * 100) / 100, c: Math.round(c * 100) / 100, v: Math.round(v) });
}

function afficher(f, v) {
  $('note').textContent = f ? midiToName(freqToMidi(f)) : '–';
  const pct = Math.max(0, Math.min(100, ((v + 60) / 60) * 100));
  $('jauge-niveau').style.width = pct + '%';
}

function envoyer(msg) {
  if (conn && conn.open) {
    try { conn.send(msg); } catch (e) { /* canal fermé */ }
  }
}

function statut(txt, ok = false) {
  $('statut').textContent = txt;
  $('statut').classList.toggle('ok', ok);
}

function connecter() {
  statut('Connexion…');
  if (!peer || peer.destroyed) {
    peer = new Peer();
    peer.on('error', (e) => {
      console.error(e);
      if (e.type === 'peer-unavailable') statut("Écran introuvable. Rescanne le QR code.");
      else statut('Erreur de connexion, nouvel essai…');
      setTimeout(reconnecter, 2000);
    });
    peer.on('disconnected', () => { try { peer.reconnect(); } catch (e) { /* ignoré */ } });
  }
  const ouvrir = () => {
    conn = peer.connect(ecranId, { serialization: 'json', reliable: false });
    conn.on('open', () => {
      statut('Connecté', true);
      envoyer(bonjour());
    });
    conn.on('data', recevoir);
    conn.on('close', () => { statut('Déconnecté, nouvel essai…'); setTimeout(reconnecter, 1500); });
    conn.on('error', (e) => console.error(e));
  };
  if (peer.open) ouvrir(); else peer.once('open', ouvrir);
}

let reconnexionEnCours = false;
function reconnecter() {
  if (reconnexionEnCours) return;
  reconnexionEnCours = true;
  setTimeout(() => { reconnexionEnCours = false; }, 3000);
  try { conn && conn.close(); } catch (e) { /* ignoré */ }
  connecter();
}

function recevoir(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ping') {
    envoyer({ type: 'pong', id: msg.id, t0: msg.t0, t1: now() });
  } else if (msg.type === 'welcome') {
    document.body.style.setProperty('--couleur', msg.color);
    document.body.classList.add('colore');
    $('couleur-nom').textContent = 'Micro ' + msg.colorName;
    statut('Connecté', true);
    photoEnvoyee = false;
    envoyerPhoto();
  } else if (msg.type === 'photoOk') {
    photoEnvoyee = true;
  } else if (msg.type === 'role') {
    // Le micro 1 pilote les menus ; pendant une chanson, tout le monde redevient un micro.
    // Pendant une Scène libre, chacun peut aussi chercher des chansons (onglet « Chansons »).
    role = { t: !!msg.telecommande, menu: msg.ecran !== 'chant', file: !!msg.file, camp: msg.camp || null, photoEquipe: !!msg.photoEquipe };
    afficherRole();
  } else if (msg.type === 'atoi') {
    aToi(msg);
  } else if (msg.type === 'objetRecu' || msg.type === 'objetEtat') {
    afficherObjet(msg);
  } else if (msg.type === 'objetOk') {
    toast('Objet lancé !', false);
  } else if (msg.type === 'objetRefus') {
    toast(msg.texte || 'Pas maintenant', true);
  } else if (msg.type === 'partieFin') {
    $('objet').classList.add('cache');
  } else if (msg.type === 'vote') {
    ouvrirVote(msg);
  } else if (msg.type === 'noteOk') {
    if (vote && msg.n === vote.n) { vote.confirme = true; $('vote-merci').textContent = 'Merci, vote enregistré ✓'; }
  } else if (msg.type === 'voteFin') {
    vote = null; $('vote').classList.add('cache');
  } else if (msg.type === 'photoEquipeOk') {
    photoEquipeEnvoyee = true; toast('Photo d\'équipe envoyée ✓', false);
  } else if (msg.type === 'resultats') {
    if (msg.n === rechercheN) { rechercheEnCours = null; afficherResultats(msg.liste || []); }
  } else if (msg.type === 'demandeOk') {
    const d = demandes.get(msg.n);
    if (d) { demandes.delete(msg.n); clearTimeout(d.minuteur); }
    if (d || msg.refus) toast(msg.refus ? msg.refus : `✓ « ${msg.titre} » ajoutée à la file (n° ${msg.place})`, !!msg.refus);
  } else if (msg.type === 'full') {
    statut("Déjà 4 micros connectés. Attends qu'une place se libère.");
  }
}

// ---------- Rôle : télécommande, chansons, micro ----------
let role = { t: false, menu: true, file: false };
let onglet = 'telecommande';
function afficherRole() {
  const { t, menu, file } = role;
  const chansons = menu && file;
  const ong = t && chansons ? onglet : (chansons ? 'chansons' : 'telecommande');
  $('onglets').classList.toggle('cache', !(t && chansons));
  $('telecommande').classList.toggle('cache', !(t && menu && ong === 'telecommande'));
  $('chansons').classList.toggle('cache', !(chansons && ong === 'chansons'));
  document.body.classList.toggle('mode-telecommande', menu && (t || chansons));
  $('pause-flottante').classList.toggle('cache', !(t && !menu));
  document.querySelectorAll('[data-onglet]').forEach((b) => b.classList.toggle('choisi', b.dataset.onglet === ong));
  // Équipe et photo d'équipe (préparation d'une partie)
  const c = role.camp;
  $('mon-camp').classList.toggle('cache', !c);
  if (c) { $('mon-camp').textContent = c.nom; $('mon-camp').style.setProperty('--c', c.couleur); }
  $('btn-photo-equipe').classList.toggle('cache', !role.photoEquipe);
  if (menu) $('objet').classList.add('cache');
  if (chansons && ong === 'chansons' && !$('resultats-chansons').childElementCount) chercherChanson();
}
document.querySelectorAll('[data-onglet]').forEach((b) => b.addEventListener('click', () => { onglet = b.dataset.onglet; afficherRole(); }));

// Recherche dans la bibliothèque de l'écran (la liaison peut perdre un message : on réessaie)
let rechercheN = 0;
let rechercheEnCours = null;
let minuteurSaisie = 0;
function chercherChanson(essai = 0) {
  if (essai === 0) rechercheN++;
  const n = rechercheN;
  envoyer({ type: 'recherche', q: $('recherche-chanson').value, n });
  clearTimeout(rechercheEnCours);
  if (essai < 3) rechercheEnCours = setTimeout(() => { if (n === rechercheN) chercherChanson(essai + 1); }, 2000);
}
$('recherche-chanson').addEventListener('input', () => { clearTimeout(minuteurSaisie); minuteurSaisie = setTimeout(chercherChanson, 300); });
function afficherResultats(liste) {
  clearTimeout(rechercheEnCours);
  const zone = $('resultats-chansons');
  zone.innerHTML = liste.length ? '' : '<p class="vide">Aucune chanson trouvée.</p>';
  for (const c of liste) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'resultat-chanson';
    b.innerHTML = '<span class="rc-titre"></span><span class="rc-artiste"></span><span class="rc-plus">＋</span>';
    b.querySelector('.rc-titre').textContent = c.t;
    b.querySelector('.rc-artiste').textContent = c.a + (c.n ? '' : ' · paroles');
    b.addEventListener('click', () => demander(c));
    zone.appendChild(b);
  }
}
const demandes = new Map();
let demandeN = 0;
function demander(c) {
  const n = ++demandeN;
  const essayer = (k) => {
    envoyer({ type: 'demande', k: c.k, n });
    const d = demandes.get(n);
    if (d && k < 4) d.minuteur = setTimeout(() => essayer(k + 1), 2000);
  };
  demandes.set(n, { minuteur: 0 });
  if (navigator.vibrate) navigator.vibrate(15);
  essayer(0);
}
let minuteurToast = 0;
function toast(texte, erreur) {
  const t = $('toast');
  t.textContent = texte;
  t.classList.toggle('erreur', erreur);
  t.classList.remove('cache');
  clearTimeout(minuteurToast);
  minuteurToast = setTimeout(() => t.classList.add('cache'), 3000);
}

// ---------- Parties : « À TOI ! », objets de la Battle, votes du Jury, photo d'équipe ----------
let minuteurAtoi = 0;
function aToi(msg) {
  const a = $('atoi');
  a.style.setProperty('--c', msg.couleur || '#FFD23F');
  a.classList.remove('cache');
  if (navigator.vibrate) navigator.vibrate([200, 80, 200, 80, 400]);
  clearTimeout(minuteurAtoi);
  minuteurAtoi = setTimeout(() => a.classList.add('cache'), 2200);
}
function afficherObjet(msg) {
  $('objet').classList.remove('cache');
  if (msg.jauge != null) $('objet-jauge').style.width = Math.round(msg.jauge * 100) + '%';
  const o = msg.objet;
  $('objet-emoji').textContent = o ? o.emoji : '🎁';
  $('objet-nom').textContent = o ? o.nom : (msg.monTour ? 'Chante bien pour remplir ta jauge !' : "Prépare-toi pour ton tour");
  $('objet-aide').textContent = o ? o.aide : '';
  $('btn-objet').disabled = !o || msg.utilisable === false;
  $('btn-objet').classList.toggle('pret', !!o && msg.utilisable !== false);
  if (msg.type === 'objetRecu') { if (navigator.vibrate) navigator.vibrate([60, 40, 60, 40, 200]); toast(`Objet gagné : ${o.emoji} ${o.nom} !`, false); }
}
$('btn-objet').addEventListener('click', () => { if (navigator.vibrate) navigator.vibrate(30); envoyer({ type: 'utiliser' }); });

let vote = null;
function ouvrirVote(msg) {
  if (vote && vote.n === msg.n) return; // demande renvoyée : déjà affichée
  vote = { n: msg.n, confirme: false };
  $('vote-nom').textContent = msg.nom;
  $('vote-titre').textContent = msg.titre ? `« ${msg.titre} »` : '';
  $('vote-merci').textContent = '';
  document.querySelectorAll('[data-etoiles]').forEach((b) => b.classList.remove('allumee'));
  $('vote').classList.remove('cache');
  if (navigator.vibrate) navigator.vibrate(100);
}
document.querySelectorAll('[data-etoiles]').forEach((b) => b.addEventListener('click', () => {
  if (!vote) return;
  const e = Number(b.dataset.etoiles);
  document.querySelectorAll('[data-etoiles]').forEach((x) => x.classList.toggle('allumee', Number(x.dataset.etoiles) <= e));
  if (navigator.vibrate) navigator.vibrate(20);
  const n = vote.n;
  const envoyerNote = (k) => {
    if (!vote || vote.n !== n || vote.confirme || k > 5) return;
    envoyer({ type: 'note', n, etoiles: e });
    setTimeout(() => envoyerNote(k + 1), 1500);
  };
  vote.confirme = false;
  envoyerNote(0);
  $('vote-merci').textContent = 'Envoi…';
}));

let photoEquipeEnvoyee = false;
$('btn-photo-equipe').addEventListener('click', () => $('fichier-equipe').click());
$('fichier-equipe').addEventListener('change', async () => {
  const f = $('fichier-equipe').files[0];
  if (!f) return;
  try {
    const img = await createImageBitmap(f);
    // Photo de groupe : 480 × 270 (format paysage), recadrée au centre
    const c = document.createElement('canvas');
    c.width = 480; c.height = 270;
    const r = Math.max(480 / img.width, 270 / img.height);
    c.getContext('2d').drawImage(img, (480 - img.width * r) / 2, (270 - img.height * r) / 2, img.width * r, img.height * r);
    const data = c.toDataURL('image/jpeg', 0.75);
    photoEquipeEnvoyee = false;
    const essayer = (k) => { if (photoEquipeEnvoyee || k > 6) return; envoyer({ type: 'photoEquipe', data }); setTimeout(() => essayer(k + 1), 2000); };
    essayer(0);
  } catch (e) { console.error(e); }
  $('fichier-equipe').value = '';
});

async function garderEcranAllume() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (e) { /* non supporté : tant pis */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    garderEcranAllume();
    if (audio) audio.ctx.resume();
    if (conn && !conn.open) reconnecter();
  }
});
