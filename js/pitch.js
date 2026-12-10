// Détection de hauteur (algorithme de McLeod, "MPM"), sans dépendance.
// Entrée : un tableau de samples (Float32Array). Sortie : { freq, clarity }.

export function createPitchDetector(sampleRate, { minFreq = 65, maxFreq = 1400, threshold = 0.9 } = {}) {
  const minLag = Math.max(2, Math.floor(sampleRate / maxFreq));
  const maxLagLimit = Math.ceil(sampleRate / minFreq);
  let nsdf = new Float32Array(maxLagLimit + 2);

  return function detect(buf) {
    const n = buf.length;
    const maxLag = Math.min(maxLagLimit, Math.floor(n / 2));
    if (nsdf.length < maxLag + 2) nsdf = new Float32Array(maxLag + 2);

    // Fonction de différence normalisée (NSDF)
    for (let tau = 0; tau <= maxLag; tau++) {
      let acf = 0, m = 0;
      const lim = n - tau;
      for (let i = 0; i < lim; i++) {
        const a = buf[i], b = buf[i + tau];
        acf += a * b;
        m += a * a + b * b;
      }
      nsdf[tau] = m > 0 ? (2 * acf) / m : 0;
    }

    // Maxima "clés" : un par zone positive, après le premier passage sous zéro
    const peaks = [];
    let tau = 1;
    while (tau < maxLag && nsdf[tau] > 0) tau++;
    while (tau < maxLag) {
      while (tau < maxLag && nsdf[tau] <= 0) tau++;
      let best = -1, bestVal = -Infinity;
      while (tau < maxLag && nsdf[tau] > 0) {
        if (nsdf[tau] > bestVal && tau >= minLag) { bestVal = nsdf[tau]; best = tau; }
        tau++;
      }
      if (best > 0) peaks.push(best);
    }
    if (!peaks.length) return { freq: 0, clarity: 0 };

    let highest = 0;
    for (const p of peaks) highest = Math.max(highest, nsdf[p]);
    const cut = threshold * highest;
    const p = peaks.find((q) => nsdf[q] >= cut);

    // Interpolation parabolique autour du pic
    const a = nsdf[p - 1], b = nsdf[p], c = nsdf[p + 1];
    const denom = a - 2 * b + c;
    const shift = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
    const period = p + shift;
    const clarity = b - 0.25 * (a - c) * shift;
    return { freq: sampleRate / period, clarity: Math.min(1, clarity) };
  };
}

const NOMS = ['Do', 'Do#', 'Ré', 'Ré#', 'Mi', 'Fa', 'Fa#', 'Sol', 'Sol#', 'La', 'La#', 'Si'];

export function freqToMidi(f) {
  return 69 + 12 * Math.log2(f / 440);
}

export function midiToName(m) {
  const r = Math.round(m);
  return NOMS[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1);
}

export function rmsDb(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  const rms = Math.sqrt(s / buf.length);
  return rms > 0 ? 20 * Math.log10(rms) : -120;
}

// Horloge commune (ms depuis 1970, précision sub-milliseconde)
export function now() {
  return performance.timeOrigin + performance.now();
}
