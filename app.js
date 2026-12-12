/* =====================================================================
   Wan Studio — client 100 % navigateur pour SpicyAPI (Wan 3.0 R2V)

   Flux d'une génération :
     1. Upload de chaque média de référence (image / audio)
          POST /api/v1/common/upload-url   → ticket (URL présignée)
          PUT  <uploadUrl>                 → octets du fichier
          POST /api/v1/files/{fileId}/commit → uri "spicy://f/fil_..."
     2. Devis          POST /api/v1/jobs/quote      → quoteId, estimatedCost
     3. Lancement      POST /api/v1/jobs/createTask → taskId
     4. Suivi          GET  /api/v1/jobs/recordInfo?taskId=… (polling)
     5. Résultat       output.assets[] (mime video/*) → lecture + téléchargement

   Toutes les réponses de l'API suivent l'enveloppe { code, msg, data, request_id }
   (succès = code 200). Doc : https://docs.spicyapi.ai
   ===================================================================== */
'use strict';

/* =====================================================================
   1. CONFIGURATION
   ===================================================================== */
const CONFIG = {
  DEFAULT_BASE_URL: 'https://api.spicyapi.ai',

  /** Modèles proposés. Les prix servent uniquement à l'estimation locale ;
      le devis exact vient de /api/v1/jobs/quote au moment du lancement. */
  MODELS: [
    {
      id: 'alibaba/wan-3.0/reference-to-video',
      label: 'Wan 3.0 · Reference-to-Video',
      prices: { '480p': 0.045, '720p': 0.09, '1080p': 0.18 }, // USD / seconde
    },
    {
      id: 'alibaba/wan-3.0-prime/reference-to-video',
      label: 'Wan 3.0 Prime · Reference-to-Video',
      prices: { '480p': 0.0612, '720p': 0.126, '1080p': 0.252 },
    },
  ],

  LIMITS: {
    maxImages: 10,
    maxAudios: 5,
    maxAudioSeconds: 15,              // durée totale de tous les audios de référence
    maxImageBytes: 10 * 1024 * 1024,  // 10 Mio
    maxAudioBytes: 90 * 1024 * 1024,  // 90 Mio
  },

  /** Un upload SpicyAPI est conservé 24 h ; on le réutilise jusqu'à 20 h par sécurité. */
  UPLOAD_REUSE_MS: 20 * 60 * 60 * 1000,
  /** Les URL signées des vidéos expirent après ~20 min ; on rafraîchit au-delà de 15. */
  VIDEO_URL_TTL_MS: 15 * 60 * 1000,

  POLL: { initialMs: 2000, factor: 1.5, maxMs: 10000 },
  HISTORY_MAX: 60,

  STORAGE: {
    apiKey: 'wan.apiKey',
    settings: 'wan.settings',
    history: 'wan.history',
    presets: 'wan.presets',
    lastForm: 'wan.lastForm',
    consent: 'wan.consent.v1',
  },
};

/** Presets par défaut : briques de prompt (cadrage, caméra, lip-sync…) à combiner.
    Ajoutez vos propres scènes avec « + Enregistrer comme preset » : elles sont
    sauvegardées localement et exportables en JSON (Réglages → Avancé). */
const DEFAULT_PRESETS = [
  { id: 'p-lipsync', name: 'Lip-sync voix', text: 'The person from reference image 1 speaks directly to the camera, lips precisely synchronized with the reference audio, natural facial expressions, subtle head movements.' },
  { id: 'p-identity', name: 'Identité fidèle', text: 'Keep the exact face, hairstyle and skin tone of the person in reference image 1 throughout the whole video, consistent identity.' },
  { id: 'p-closeup', name: 'Gros plan', text: 'Intimate close-up shot, shallow depth of field, face and shoulders filling the frame.' },
  { id: 'p-pov', name: 'POV', text: 'First-person POV camera, handheld feel, eye-level perspective, subject looking into the lens.' },
  { id: 'p-tripod', name: 'Caméra fixe', text: 'Static camera on a tripod, no camera movement, steady framing.' },
  { id: 'p-dolly', name: 'Travelling lent', text: 'Slow cinematic dolly-in toward the subject, smooth motion.' },
  { id: 'p-bedroom', name: 'Chambre tamisée', text: 'Dim bedroom at night, warm bedside lamp light, soft shadows, cozy atmosphere.' },
  { id: 'p-golden', name: 'Golden hour', text: 'Warm golden-hour sunlight through the window, soft glow on the skin.' },
  { id: 'p-cine', name: 'Look ciné', text: 'Cinematic color grading, 35mm film look, high detail, realistic skin texture, 24fps motion.' },
  { id: 'p-quality', name: 'Qualité +', text: 'Ultra realistic, sharp focus, natural lighting, smooth fluid motion, no distortion, no extra limbs.' },
];

/* =====================================================================
   2. STOCKAGE LOCAL
   ===================================================================== */
const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch (e) { console.warn('localStorage plein ?', e); toast('Stockage local plein : videz l\'historique.', 'warn'); }
  },
  remove(key) { localStorage.removeItem(key); },
};

/* =====================================================================
   3. ÉTAT DE L'APPLICATION
   ===================================================================== */
const state = {
  apiKey: store.get(CONFIG.STORAGE.apiKey, ''),
  settings: Object.assign(
    { model: CONFIG.MODELS[0].id, baseUrl: CONFIG.DEFAULT_BASE_URL, confirmCost: true },
    store.get(CONFIG.STORAGE.settings, {}),
  ),
  /** Médias de référence : { id, kind:'image'|'audio', file?, url?, uri?, uploadedAt?,
      name, size, duration?, preview, thumb? } */
  images: [],
  audios: [],
  history: store.get(CONFIG.STORAGE.history, []),
  presets: store.get(CONFIG.STORAGE.presets, null) || DEFAULT_PRESETS.slice(),
  pollers: new Map(),   // taskId → { stop() }
  currentTaskId: null,  // tâche affichée dans la carte « Génération »
  busy: false,
  timerId: null,
  schema: null,         // inputSchema du modèle (si récupéré)
  installEvent: null,
};

/* =====================================================================
   4. UTILITAIRES
   ===================================================================== */
const $ = (id) => document.getElementById(id);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function fmtUSD(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`;
}
function fmtBytes(b) {
  if (!b && b !== 0) return '';
  if (b < 1024) return `${b} o`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(0)} Ko`;
  return `${(b / 1024 ** 2).toFixed(1)} Mo`;
}
function fmtSec(s) { return Number.isFinite(s) ? `${s.toFixed(1)} s` : '? s'; }
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
function fmtDate(ts) {
  return new Date(ts).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function currentModel() {
  return CONFIG.MODELS.find((m) => m.id === state.settings.model) || CONFIG.MODELS[0];
}
function debounce(fn, ms) {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Normalise le type MIME pour qu'il corresponde à la liste acceptée par SpicyAPI. */
function normalizeMime(file) {
  const t = (file.type || '').toLowerCase();
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (t === 'audio/mp3' || t === 'audio/mpeg3' || (!t && ext === 'mp3')) return 'audio/mpeg';
  if (['audio/x-wav', 'audio/wave', 'audio/vnd.wave'].includes(t) || (!t && ext === 'wav')) return 'audio/wav';
  if (t === 'image/jpg') return 'image/jpeg';
  if (!t && ['jpg', 'jpeg'].includes(ext)) return 'image/jpeg';
  if (!t && ['png', 'webp', 'gif'].includes(ext)) return `image/${ext}`;
  return t;
}

/** Lit la durée d'un audio (fichier local ou URL https). */
function readAudioDuration(src) {
  return new Promise((resolve) => {
    const a = new Audio();
    a.preload = 'metadata';
    const done = (v) => { a.src = ''; resolve(v); };
    a.onloadedmetadata = () => done(Number.isFinite(a.duration) ? a.duration : NaN);
    a.onerror = () => done(NaN);
    setTimeout(() => done(NaN), 8000);
    a.src = src;
  });
}

/** Miniature JPEG (dataURL ~5 Ko) pour l'historique et la réutilisation des références. */
async function makeThumb(src, size = 160) {
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.crossOrigin = 'anonymous';
      i.onload = () => res(i); i.onerror = rej; i.src = src;
    });
    const scale = size / Math.max(img.naturalWidth, img.naturalHeight);
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.7);
  } catch { return null; }
}

/* ---------- Toasts ---------- */
function toast(message, type = 'info', ms = 4500) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

/* =====================================================================
   5. CLIENT API SPICYAPI
   ===================================================================== */
class ApiError extends Error {
  constructor(message, { code, status, requestId } = {}) {
    super(message);
    this.code = code; this.status = status; this.requestId = requestId;
  }
}

/** Traduit les codes d'erreur connus en message lisible. */
function explainError(err) {
  const map = {
    401: 'Clé API invalide ou manquante.',
    403: 'Accès refusé pour cette clé.',
    429: 'Trop de requêtes : réessayez dans quelques secondes.',
    40003: 'Fichier refusé (type ou taille non conforme).',
    40004: 'Combinaison de paramètres non supportée par ce modèle.',
    40201: 'Solde insuffisant : rechargez votre compte SpicyAPI.',
    40202: 'Plafond de dépenses atteint.',
    40310: 'Adresse e-mail du compte SpicyAPI non vérifiée.',
    50301: 'Aucun fournisseur disponible pour le moment, réessayez plus tard.',
    50302: 'Échec côté fournisseur (le montant a été remboursé).',
  };
  const base = map[err.code] || map[err.status] || err.message || 'Erreur inconnue';
  return err.message && map[err.code] && err.message !== base ? `${base} (${err.message})` : base;
}

const api = {
  base() { return (state.settings.baseUrl || CONFIG.DEFAULT_BASE_URL).replace(/\/+$/, ''); },

  /**
   * Requête JSON authentifiée. Déballe l'enveloppe { code, msg, data }.
   * @returns {Promise<any>} le champ `data`
   */
  async request(method, path, body, { headers = {}, signal } = {}) {
    if (!state.apiKey) throw new ApiError('Aucune clé API enregistrée.', { status: 401 });
    let res;
    try {
      res = await fetch(this.base() + path, {
        method,
        signal,
        headers: {
          Authorization: `Bearer ${state.apiKey}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new ApiError('Réseau indisponible ou requête bloquée.', { status: 0 });
    }

    let json = null;
    try { json = await res.json(); } catch { /* réponse non JSON */ }

    const code = json?.code ?? res.status;
    if (!res.ok || (json && code !== 200 && code !== 0)) {
      const err = new ApiError(json?.msg || json?.message || `HTTP ${res.status}`, {
        code, status: res.status, requestId: json?.request_id || res.headers.get('X-Request-Id'),
      });
      err.retryAfter = Number(res.headers.get('Retry-After')) || 0;
      throw err;
    }
    return json?.data ?? json;
  },

  /** Solde du compte (USD, chaînes décimales). */
  balance() { return this.request('GET', '/api/v1/chat/credit'); },

  /** Schéma d'entrée du modèle (types, enums, valeurs par défaut). */
  modelInfo(modelId) { return this.request('GET', `/api/v1/models/${encodeURIComponent(modelId)}`); },

  quote(model, input) { return this.request('POST', '/api/v1/jobs/quote', { model, input }); },

  createTask(model, input, { quoteId, expectedCost } = {}) {
    const body = { model, input };
    if (quoteId) body.quoteId = quoteId;
    if (expectedCost) body.expectedCost = expectedCost;
    return this.request('POST', '/api/v1/jobs/createTask', body, { headers: { 'Idempotency-Key': uid() } });
  },

  task(taskId) { return this.request('GET', `/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`); },

  downloadUrl(taskId) { return this.request('POST', '/api/v1/common/download-url', { taskId, download: true }); },

  /**
   * Upload d'un fichier en 3 étapes (ticket → PUT présigné → commit).
   * @param {Blob} file
   * @param {string} contentType  type MIME accepté par l'API
   * @param {(ratio:number)=>void} onProgress
   * @returns {Promise<string>} uri "spicy://f/fil_..."
   */
  async upload(file, contentType, onProgress = () => {}) {
    const ticket = await this.request('POST', '/api/v1/common/upload-url', { contentType, bytes: file.size });
    if (ticket.maxBytes && file.size > ticket.maxBytes) {
      throw new ApiError(`Fichier trop lourd (max ${fmtBytes(ticket.maxBytes)}).`, { code: 40003 });
    }

    // PUT direct vers le stockage, SANS header Authorization.
    // XHR plutôt que fetch pour avoir la progression d'upload.
    await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(ticket.method || 'PUT', ticket.uploadUrl);
      for (const [k, v] of Object.entries(ticket.headers || {})) {
        // Content-Length / Host sont gérés par le navigateur (headers interdits).
        if (!/^(content-length|host)$/i.test(k)) xhr.setRequestHeader(k, v);
      }
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new ApiError(`Upload refusé par le stockage (HTTP ${xhr.status}).`, { status: xhr.status })));
      xhr.onerror = () => reject(new ApiError('Upload interrompu (réseau).', { status: 0 }));
      xhr.send(file.type === contentType ? file : new Blob([file], { type: contentType }));
    });

    const committed = await this.request('POST', `/api/v1/files/${encodeURIComponent(ticket.fileId)}/commit`, {});
    if (!committed?.uri) throw new ApiError('Commit sans URI retournée.');
    onProgress(1);
    return committed.uri;
  },
};

/* =====================================================================
   6. CLÉ API, RÉGLAGES & CRÉDITS
   ===================================================================== */
function saveApiKey(key) {
  state.apiKey = key.trim();
  if (state.apiKey) store.set(CONFIG.STORAGE.apiKey, state.apiKey);
  else store.remove(CONFIG.STORAGE.apiKey);
  $('keyCard').hidden = !!state.apiKey;
}

function saveSettings() {
  store.set(CONFIG.STORAGE.settings, state.settings);
  $('modelLabel').textContent = currentModel().label;
  updateCost();
}

async function refreshCredits({ silent = true } = {}) {
  const pill = $('creditsPill');
  if (!state.apiKey) { $('creditsValue').textContent = '— $'; pill.className = 'pill'; return null; }
  try {
    const bal = await api.balance();
    const available = Number(bal?.available ?? bal?.balance ?? bal?.total);
    $('creditsValue').textContent = fmtUSD(available);
    pill.className = `pill ${available < 1 ? 'low' : 'ok'}`;
    pill.title = `Disponible : ${bal?.available ?? '?'} $ · Bloqué : ${bal?.held ?? '0'} $ · Total : ${bal?.total ?? '?'} $`;
    return bal;
  } catch (e) {
    pill.className = 'pill err';
    $('creditsValue').textContent = 'erreur';
    if (!silent) toast(explainError(e), 'err');
    return null;
  }
}

/** Récupère le schéma du modèle pour adapter l'UI (formats autorisés, etc.). */
async function loadModelSchema() {
  state.schema = null;
  if (!state.apiKey) return;
  try {
    const info = await api.modelInfo(state.settings.model);
    const schema = info?.inputSchema || info?.input_schema || info?.schema || null;
    state.schema = schema;
    applySchemaToUI(schema);
  } catch (e) {
    console.info('Schéma du modèle indisponible (non bloquant) :', e.message);
  }
}

/** Désactive les options que le modèle n'accepte pas (si le schéma expose des enums). */
function applySchemaToUI(schema) {
  const props = schema?.properties;
  if (!props) return;
  const restrict = (name, field) => {
    const allowed = props[field]?.enum;
    if (!Array.isArray(allowed)) return;
    const strAllowed = allowed.map(String);
    document.querySelectorAll(`input[name="${name}"]`).forEach((input) => {
      input.disabled = !strAllowed.includes(input.value);
      if (input.disabled && input.checked) {
        const first = [...document.querySelectorAll(`input[name="${name}"]`)].find((i) => !i.disabled);
        if (first) first.checked = true;
      }
    });
  };
  restrict('aspect_ratio', 'aspect_ratio');
  restrict('resolution', 'resolution');
  restrict('duration', 'duration_seconds');
  updateCost();
}

/* =====================================================================
   7. MÉDIAS DE RÉFÉRENCE (images + audio)
   ===================================================================== */
const L = CONFIG.LIMITS;

function totalAudioSeconds() {
  return state.audios.reduce((s, a) => s + (Number.isFinite(a.duration) ? a.duration : 0), 0);
}

/** Ajoute des fichiers locaux après validation. */
async function addFiles(fileList, kind) {
  const files = [...fileList];
  for (const file of files) {
    const mime = normalizeMime(file);
    if (kind === 'image') {
      if (state.images.length >= L.maxImages) { toast(`${L.maxImages} images maximum.`, 'warn'); break; }
      if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) { toast(`${file.name} : format non supporté.`, 'err'); continue; }
      if (file.size > L.maxImageBytes) { toast(`${file.name} : 10 Mo maximum.`, 'err'); continue; }
      const preview = URL.createObjectURL(file);
      state.images.push({ id: uid(), kind, file, mime, name: file.name, size: file.size, preview, thumb: await makeThumb(preview) });
    } else {
      if (state.audios.length >= L.maxAudios) { toast(`${L.maxAudios} fichiers audio maximum.`, 'warn'); break; }
      if (!/^audio\/(mpeg|wav)$/.test(mime)) { toast(`${file.name} : utilisez du MP3 ou du WAV.`, 'err'); continue; }
      if (file.size > L.maxAudioBytes) { toast(`${file.name} : 90 Mo maximum.`, 'err'); continue; }
      const preview = URL.createObjectURL(file);
      const duration = await readAudioDuration(preview);
      state.audios.push({ id: uid(), kind, file, mime, name: file.name, size: file.size, preview, duration });
      if (totalAudioSeconds() > L.maxAudioSeconds) {
        toast(`Audio total ${fmtSec(totalAudioSeconds())} > ${L.maxAudioSeconds} s : raccourcissez vos extraits.`, 'warn', 6000);
      }
    }
  }
  renderMedia();
  persistForm();
}

/** Ajoute un média distant (https:// direct ou spicy:// déjà uploadé). */
async function addRemote(kind, url, extra = {}) {
  if (!/^(https:\/\/|spicy:\/\/)/i.test(url)) { toast('URL invalide : https:// ou spicy:// uniquement.', 'err'); return; }
  const list = kind === 'image' ? state.images : state.audios;
  const max = kind === 'image' ? L.maxImages : L.maxAudios;
  if (list.length >= max) { toast(`Limite atteinte (${max}).`, 'warn'); return; }
  const isSpicy = url.startsWith('spicy://');
  const item = {
    id: uid(), kind, name: extra.name || url.split('/').pop().split('?')[0] || url,
    url: isSpicy ? undefined : url,
    uri: isSpicy ? url : undefined,
    uploadedAt: extra.uploadedAt,
    preview: isSpicy ? (extra.thumb || null) : url,
    thumb: extra.thumb || null,
    duration: extra.duration,
  };
  if (kind === 'audio' && !isSpicy && !Number.isFinite(item.duration)) item.duration = await readAudioDuration(url);
  if (kind === 'image' && !isSpicy && !item.thumb) item.thumb = await makeThumb(url);
  list.push(item);
  renderMedia();
  persistForm();
}

function removeMedia(kind, id) {
  const list = kind === 'image' ? state.images : state.audios;
  const i = list.findIndex((m) => m.id === id);
  if (i < 0) return;
  if (list[i].file && list[i].preview) URL.revokeObjectURL(list[i].preview);
  list.splice(i, 1);
  renderMedia();
  persistForm();
}

function mediaState(m) {
  if (m.url) return 'URL';
  if (m.uri && m.uploadedAt && Date.now() - m.uploadedAt < CONFIG.UPLOAD_REUSE_MS) return 'envoyé';
  if (m.uri && !m.file) return 'spicy';
  return 'local';
}

function renderMedia() {
  // Images
  const grid = $('imageList');
  grid.innerHTML = '';
  state.images.forEach((m, i) => {
    const el = document.createElement('div');
    el.className = 'thumb';
    el.innerHTML = `
      ${m.preview ? `<img src="${escapeHtml(m.preview)}" alt="${escapeHtml(m.name)}" loading="lazy" />` : ''}
      <span class="idx">#${i + 1}</span>
      <span class="state">${mediaState(m)}</span>
      <button class="rm" type="button" aria-label="Retirer ${escapeHtml(m.name)}">✕</button>`;
    el.querySelector('.rm').onclick = () => removeMedia('image', m.id);
    grid.appendChild(el);
  });

  // Audio
  const list = $('audioList');
  list.innerHTML = '';
  state.audios.forEach((m, i) => {
    const el = document.createElement('div');
    el.className = 'audio-item';
    const playable = m.file || m.url;
    el.innerHTML = `
      <span class="a-name">🎙️ Audio ${i + 1} · ${escapeHtml(m.name)}</span>
      <span class="a-meta">${fmtSec(m.duration)}${m.size ? ' · ' + fmtBytes(m.size) : ''} · ${mediaState(m)}</span>
      ${playable ? `<audio controls preload="metadata" src="${escapeHtml(m.preview)}"></audio>` : ''}
      <button class="rm" type="button" aria-label="Retirer ${escapeHtml(m.name)}">✕</button>`;
    el.querySelector('.rm').onclick = () => removeMedia('audio', m.id);
    list.appendChild(el);
  });

  // Jauge de durée audio totale
  const total = totalAudioSeconds();
  const meter = $('audioTotal');
  meter.hidden = state.audios.length === 0;
  meter.classList.toggle('over', total > L.maxAudioSeconds);
  $('audioTotalBar').style.width = `${clamp((total / L.maxAudioSeconds) * 100, 0, 100)}%`;
  $('audioTotalText').textContent = `${total.toFixed(1)} / ${L.maxAudioSeconds} s`;
}

/** Branche un dropzone (clic, clavier, glisser-déposer). */
function setupDropzone(zoneId, inputId, kind) {
  const zone = $(zoneId), input = $(inputId);
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { addFiles(input.files, kind); input.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('drag'); }));
  zone.addEventListener('drop', (e) => e.dataTransfer?.files?.length && addFiles(e.dataTransfer.files, kind));
}

/** Upload tous les médias locaux non encore envoyés ; renvoie les listes d'URI/URL. */
async function uploadAllMedia(onProgress) {
  const all = [...state.images, ...state.audios];
  const pending = all.filter((m) => m.file && !(m.uri && Date.now() - m.uploadedAt < CONFIG.UPLOAD_REUSE_MS));
  const totalBytes = pending.reduce((s, m) => s + m.size, 0) || 1;
  let doneBytes = 0;

  for (const m of pending) {
    onProgress(doneBytes / totalBytes, `Upload ${m.kind === 'image' ? "de l'image" : "de l'audio"} « ${m.name} »…`);
    m.uri = await api.upload(m.file, m.mime, (r) => onProgress((doneBytes + r * m.size) / totalBytes));
    m.uploadedAt = Date.now();
    doneBytes += m.size;
  }
  onProgress(1);
  renderMedia();
  persistForm();

  const ref = (m) => m.uri || m.url;
  return {
    images: state.images.map(ref).filter(Boolean),
    audios: state.audios.map(ref).filter(Boolean),
  };
}

/* =====================================================================
   8. FORMULAIRE : lecture, coût estimé, sauvegarde
   ===================================================================== */
function readForm() {
  const radio = (name) => document.querySelector(`input[name="${name}"]:checked`)?.value;
  return {
    prompt: $('prompt').value.trim(),
    duration: Number(radio('duration')),
    resolution: radio('resolution'),
    aspect_ratio: radio('aspect_ratio'),
    sound: $('soundToggle').checked,
    seed: Math.max(0, parseInt($('seedInput').value, 10) || 0),
    expansion: $('expansionSelect').value, // '' | 'true' | 'false'
  };
}

function writeForm(p = {}) {
  if (p.prompt !== undefined) $('prompt').value = p.prompt;
  const setRadio = (name, v) => {
    const el = document.querySelector(`input[name="${name}"][value="${v}"]`);
    if (el && !el.disabled) el.checked = true;
  };
  if (p.duration) setRadio('duration', p.duration);
  if (p.resolution) setRadio('resolution', p.resolution);
  if (p.aspect_ratio) setRadio('aspect_ratio', p.aspect_ratio);
  if (p.sound !== undefined) $('soundToggle').checked = !!p.sound;
  if (p.seed !== undefined) $('seedInput').value = p.seed;
  if (p.expansion !== undefined) $('expansionSelect').value = p.expansion;
  updatePromptCount();
  updateCost();
}

/** Construit l'objet `input` envoyé à l'API. */
function buildInput(form, refs) {
  const input = {
    prompt: form.prompt,
    duration_seconds: form.duration,
    resolution: form.resolution,
    aspect_ratio: form.aspect_ratio,
    generate_audio: form.sound,
  };
  if (refs.images.length) input.reference_image_urls = refs.images;
  if (refs.audios.length) input.reference_audio_urls = refs.audios;
  if (form.seed > 0) input.seed = form.seed;
  if (form.expansion !== '') input.enable_prompt_expansion = form.expansion === 'true';
  return input;
}

/** Estimation locale (prix catalogue × durée). Le devis exact arrive au lancement. */
function updateCost() {
  const f = readForm();
  const price = currentModel().prices[f.resolution];
  if (!price) { $('costValue').textContent = '—'; return; }
  $('costValue').textContent = `≈ ${fmtUSD(price * f.duration)}`;
  $('costHint').textContent = `${f.duration} s · ${f.resolution} · ${fmtUSD(price)}/s`;
}

function updatePromptCount() {
  $('promptCount').textContent = `${$('prompt').value.length} car.`;
}

/** Sauvegarde le brouillon (prompt + params + références déjà uploadées). */
const persistForm = debounce(() => {
  // Les fichiers locaux pas encore uploadés ne peuvent pas être sauvegardés (pas d'URI).
  const keepRef = (m) => {
    const url = m.uri || m.url;
    return url ? { url, name: m.name, thumb: m.thumb, duration: m.duration, uploadedAt: m.uploadedAt } : null;
  };
  store.set(CONFIG.STORAGE.lastForm, {
    ...readForm(),
    images: state.images.map(keepRef).filter(Boolean),
    audios: state.audios.map(keepRef).filter(Boolean),
  });
}, 400);

/** Réinjecte des références sauvegardées si l'upload est encore valide (ou URL https). */
async function restoreRefs(images = [], audios = []) {
  const fresh = (r) => r.url?.startsWith('https://') || (r.uploadedAt && Date.now() - r.uploadedAt < CONFIG.UPLOAD_REUSE_MS);
  let skipped = 0;
  for (const r of images) fresh(r) ? await addRemote('image', r.url, r) : skipped++;
  for (const r of audios) fresh(r) ? await addRemote('audio', r.url, r) : skipped++;
  return skipped;
}

/* =====================================================================
   9. GÉNÉRATION
   ===================================================================== */
function validate(form) {
  if (!state.apiKey) return 'Ajoutez votre clé API SpicyAPI.';
  if (!form.prompt) return 'Le prompt est vide.';
  if (!state.images.length && !state.audios.length) return 'Ajoutez au moins une référence (image et/ou audio).';
  if (totalAudioSeconds() > L.maxAudioSeconds) return `Les audios de référence dépassent ${L.maxAudioSeconds} s au total.`;
  return null;
}

function setBusy(on) {
  state.busy = on;
  const btn = $('generateBtn');
  btn.disabled = on;
  btn.classList.toggle('loading', on);
  btn.querySelector('.btn-label').textContent = on ? 'Envoi…' : 'Generate';
}

/** Affiche le devis et attend la confirmation de l'utilisateur. */
async function confirmQuote(quote) {
  const dlg = $('quoteDialog');
  $('quoteCost').textContent = fmtUSD(quote.estimatedCost);
  $('quoteMax').textContent = fmtUSD(quote.maxCharge ?? quote.estimatedCost);
  $('quoteBalance').textContent = '…';
  refreshCredits().then((b) => { $('quoteBalance').textContent = b ? fmtUSD(b.available) : '—'; });
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'confirm'), { once: true }));
}

async function generate() {
  if (state.busy) return;
  const form = readForm();
  const problem = validate(form);
  if (problem) {
    toast(problem, 'err');
    if (!state.apiKey) { $('keyCard').hidden = false; $('keyInput').focus(); }
    return;
  }

  // Demande la permission de notification au clic (geste utilisateur requis).
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});

  setBusy(true);
  showJobCard(null);
  setStep('upload');
  setJobStatus('Préparation des références…');
  const bar = $('uploadProgress');
  bar.hidden = false;

  try {
    // 1) Upload
    const refs = await uploadAllMedia((ratio, label) => {
      bar.firstElementChild.style.width = `${Math.round(ratio * 100)}%`;
      if (label) setJobStatus(label);
    });
    bar.hidden = true;

    // 2) Devis
    const model = currentModel().id;
    const input = buildInput(form, refs);
    setJobStatus('Calcul du devis…');
    const quote = await api.quote(model, input);
    $('costValue').textContent = fmtUSD(quote.estimatedCost);
    $('costHint').textContent = 'devis SpicyAPI';

    if (state.settings.confirmCost && !(await confirmQuote(quote))) {
      setJobStatus('Annulé avant lancement.');
      setStep(null);
      return;
    }

    // 3) Lancement
    setJobStatus('Envoi de la tâche…');
    const created = await api.createTask(model, input, { quoteId: quote.quoteId, expectedCost: quote.estimatedCost });
    const taskId = created?.taskId || created?.task_id || created?.id;
    if (!taskId) throw new ApiError('Réponse createTask sans taskId.');

    // 4) Historique + suivi
    const entry = {
      taskId, model, createdAt: Date.now(), state: created?.state || 'queued',
      prompt: form.prompt,
      params: { duration: form.duration, resolution: form.resolution, aspect_ratio: form.aspect_ratio, sound: form.sound, seed: form.seed, expansion: form.expansion },
      refs: {
        images: state.images.map((m) => ({ url: m.uri || m.url, name: m.name, thumb: m.thumb, uploadedAt: m.uploadedAt })),
        audios: state.audios.map((m) => ({ url: m.uri || m.url, name: m.name, duration: m.duration, uploadedAt: m.uploadedAt })),
      },
      cost: quote.estimatedCost,
    };
    addHistory(entry);
    showJobCard(taskId);
    startPolling(taskId);
    refreshCredits();
    toast('Génération lancée 🚀', 'ok');
  } catch (e) {
    console.error(e);
    bar.hidden = true;
    setStep('fail');
    setJobStatus(explainError(e), 'err');
    toast(explainError(e), 'err', 7000);
  } finally {
    setBusy(false);
  }
}

/* =====================================================================
   10. POLLING DES TÂCHES
   ===================================================================== */
const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'expired']);

/** Extrait l'URL vidéo d'un TaskRecord. */
function pickVideo(rec) {
  const assets = rec?.output?.assets || rec?.assets || [];
  const ready = assets.filter((a) => a?.url && !a.unavailable);
  const video = ready.find((a) => (a.mime || '').startsWith('video/')) || ready[0];
  return {
    url: video?.url || rec?.output?.url || rec?.output?.video_url || null,
    pending: assets.some((a) => a?.pending),
  };
}

function startPolling(taskId) {
  if (state.pollers.has(taskId)) return;
  let stopped = false;
  let delay = CONFIG.POLL.initialMs;
  let failures = 0;
  state.pollers.set(taskId, { stop: () => { stopped = true; } });

  (async () => {
    while (!stopped) {
      await sleep(delay);
      if (stopped) break;
      try {
        const rec = await api.task(taskId);
        failures = 0;
        const { url, pending } = pickVideo(rec);
        const patch = {
          state: rec.state || 'running',
          cost: rec.cost ?? undefined,
          settled: rec.settled,
          errorCode: rec.errorCode,
          errorMessage: rec.errorMessage,
        };
        if (url) Object.assign(patch, { videoUrl: url, videoUrlAt: Date.now() });
        if (TERMINAL.has(patch.state) && !getHistory(taskId)?.completedAt) patch.completedAt = rec.completedAt ? Date.parse(rec.completedAt) || Date.now() : Date.now();
        updateHistory(taskId, patch);

        // Terminé ET assets finalisés → on arrête.
        if (TERMINAL.has(patch.state) && !(patch.state === 'succeeded' && (pending || !url))) {
          onTaskFinished(taskId);
          break;
        }
        delay = Math.min(delay * CONFIG.POLL.factor, CONFIG.POLL.maxMs);
      } catch (e) {
        failures++;
        console.warn(`Polling ${taskId} :`, e.message);
        if (e.status === 401 || e.status === 404 || failures > 20) {
          updateHistory(taskId, { pollError: explainError(e) });
          if (state.currentTaskId === taskId) setJobStatus(`Suivi interrompu : ${explainError(e)}`, 'err');
          break;
        }
        delay = e.retryAfter ? e.retryAfter * 1000 : Math.min(delay * 2, 30000);
      }
    }
    state.pollers.delete(taskId);
    if (state.currentTaskId === taskId) renderJob();
  })();
}

function stopPolling(taskId) {
  state.pollers.get(taskId)?.stop();
  state.pollers.delete(taskId);
}

function onTaskFinished(taskId) {
  const e = getHistory(taskId);
  refreshCredits();
  if (!e) return;
  const ok = e.state === 'succeeded';
  const msg = ok ? 'Vidéo prête ✅' : `Génération ${e.state} : ${e.errorMessage || e.errorCode || ''}`;
  toast(msg, ok ? 'ok' : 'err', 6000);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification('Wan Studio', { body: msg, icon: 'icons/icon-192.png', tag: taskId }); } catch { /* iOS */ }
  }
  if (navigator.vibrate) navigator.vibrate(ok ? [80, 40, 80] : 200);
}

/* =====================================================================
   11. CARTE « GÉNÉRATION »
   ===================================================================== */
const STEP_ORDER = ['upload', 'queued', 'running', 'done'];

function setStep(step) {
  const idx = STEP_ORDER.indexOf(step);
  document.querySelectorAll('#stepper li').forEach((li, i) => {
    li.classList.remove('active', 'done', 'fail');
    if (step === 'fail') { if (i === 0) li.classList.add('fail'); return; }
    if (step === 'done') { li.classList.add('done'); return; }
    if (idx < 0) return;
    if (i < idx) li.classList.add('done');
    else if (i === idx) li.classList.add('active');
  });
}

function setJobStatus(text, type = '') {
  const el = $('jobStatus');
  el.textContent = text;
  el.className = `job-status ${type}`;
}

function showJobCard(taskId) {
  state.currentTaskId = taskId;
  $('jobCard').hidden = false;
  $('videoWrap').hidden = true;
  $('resultVideo').removeAttribute('src');
  ['downloadBtn', 'openBtn', 'stopPollBtn'].forEach((id) => ($(id).hidden = true));
  $('jobMeta').textContent = '';
  clearInterval(state.timerId);
  if (taskId) {
    renderJob();
    state.timerId = setInterval(tickTimer, 1000);
  } else {
    $('jobTimer').textContent = '00:00';
  }
  if (window.matchMedia('(max-width: 959px)').matches) $('jobCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function tickTimer() {
  const e = getHistory(state.currentTaskId);
  if (!e) return;
  const end = TERMINAL.has(e.state) ? (e.completedAt || Date.now()) : Date.now();
  $('jobTimer').textContent = fmtClock(end - e.createdAt);
  if (TERMINAL.has(e.state)) clearInterval(state.timerId);
}

const STATE_LABEL = {
  queued: 'En file d\'attente…',
  running: 'Génération en cours…',
  succeeded: 'Terminé',
  failed: 'Échec',
  canceled: 'Annulée',
  expired: 'Expirée',
};

/** Met à jour la carte à partir de l'entrée d'historique courante. */
function renderJob() {
  const e = getHistory(state.currentTaskId);
  if (!e) return;
  tickTimer();
  const polling = state.pollers.has(e.taskId);

  if (e.state === 'succeeded') setStep('done');
  else if (['failed', 'canceled', 'expired'].includes(e.state)) setStep('fail');
  else setStep(e.state === 'running' ? 'running' : 'queued');

  let status = STATE_LABEL[e.state] || e.state;
  if (e.state === 'succeeded' && !e.videoUrl) status = 'Finalisation de la vidéo…';
  if (e.errorMessage || e.errorCode) status += ` — ${e.errorMessage || e.errorCode}`;
  if (!polling && !TERMINAL.has(e.state)) status += ' (suivi en pause)';
  setJobStatus(status, e.state === 'succeeded' ? 'ok' : (['failed', 'canceled', 'expired'].includes(e.state) ? 'err' : ''));

  const hasVideo = e.state === 'succeeded' && !!e.videoUrl;
  const video = $('resultVideo');
  $('videoWrap').hidden = !hasVideo;
  if (hasVideo && video.getAttribute('src') !== e.videoUrl) {
    video.src = e.videoUrl;
    const [w, h] = (e.params?.aspect_ratio || '9:16').split(':').map(Number);
    video.style.aspectRatio = `${w} / ${h}`;
  }
  $('downloadBtn').hidden = !hasVideo;
  $('openBtn').hidden = !hasVideo;
  $('stopPollBtn').hidden = !polling;
  $('stopPollBtn').textContent = 'Arrêter le suivi';

  const cost = e.cost !== undefined ? `${fmtUSD(e.cost)}${e.settled ? '' : ' (bloqué)'}` : '';
  $('jobMeta').textContent = [`task ${e.taskId}`, e.params ? `${e.params.duration}s · ${e.params.resolution} · ${e.params.aspect_ratio}` : '', cost].filter(Boolean).join(' · ');
}

/** URL vidéo encore valide ? Sinon, on la rafraîchit via recordInfo. */
async function ensureFreshVideoUrl(taskId) {
  const e = getHistory(taskId);
  if (!e) return null;
  if (e.videoUrl && Date.now() - (e.videoUrlAt || 0) < CONFIG.VIDEO_URL_TTL_MS) return e.videoUrl;
  const rec = await api.task(taskId);
  const { url } = pickVideo(rec);
  updateHistory(taskId, { state: rec.state, videoUrl: url, videoUrlAt: Date.now() });
  return url;
}

/** Téléchargement : URL signée « attachment » → sinon blob → sinon nouvel onglet. */
async function downloadVideo(taskId) {
  const e = getHistory(taskId);
  if (!e) return;
  const filename = `wan-${new Date(e.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.mp4`;
  toast('Préparation du téléchargement…');
  try {
    const d = await api.downloadUrl(taskId);
    const url = d?.url || d?.downloadUrl || d?.signedUrl || (Array.isArray(d?.urls) && d.urls[0]) || (typeof d === 'string' ? d : null);
    if (url) return triggerDownload(url, filename);
  } catch (err) { console.info('download-url indisponible :', err.message); }

  try {
    const src = await ensureFreshVideoUrl(taskId);
    const blob = await (await fetch(src)).blob();
    const href = URL.createObjectURL(blob);
    triggerDownload(href, filename);
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  } catch {
    const src = getHistory(taskId)?.videoUrl;
    if (src) window.open(src, '_blank', 'noopener');
    else toast('Impossible de récupérer la vidéo.', 'err');
  }
}

function triggerDownload(href, filename) {
  const a = document.createElement('a');
  a.href = href; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
}

/* =====================================================================
   12. HISTORIQUE
   ===================================================================== */
function getHistory(taskId) { return state.history.find((h) => h.taskId === taskId); }

function saveHistory() {
  state.history = state.history.slice(0, CONFIG.HISTORY_MAX);
  store.set(CONFIG.STORAGE.history, state.history);
}

function addHistory(entry) {
  state.history.unshift(entry);
  saveHistory();
  renderHistory();
}

function updateHistory(taskId, patch) {
  const e = getHistory(taskId);
  if (!e) return;
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) e[k] = v;
  saveHistory();
  renderHistory();
  if (state.currentTaskId === taskId) renderJob();
}

function deleteHistory(taskId) {
  stopPolling(taskId);
  state.history = state.history.filter((h) => h.taskId !== taskId);
  saveHistory();
  renderHistory();
  if (state.currentTaskId === taskId) { $('jobCard').hidden = true; state.currentTaskId = null; }
}

function renderHistory() {
  const list = $('historyList');
  const tpl = $('historyItemTpl');
  list.innerHTML = '';
  $('historyEmpty').hidden = state.history.length > 0;
  $('clearHistoryBtn').hidden = state.history.length === 0;

  for (const e of state.history) {
    const node = tpl.content.firstElementChild.cloneNode(true);
    const ok = e.state === 'succeeded';
    const bad = ['failed', 'canceled', 'expired'].includes(e.state);
    const badge = node.querySelector('.h-badge');
    badge.textContent = STATE_LABEL[e.state] || e.state;
    badge.className = `h-badge ${ok ? 'ok' : bad ? 'err' : 'run'}`;

    const vid = node.querySelector('video');
    const poster = e.refs?.images?.[0]?.thumb;
    if (poster) vid.poster = poster;
    if (ok && e.videoUrl && Date.now() - (e.videoUrlAt || 0) < CONFIG.VIDEO_URL_TTL_MS) vid.src = `${e.videoUrl}#t=0.5`;

    node.querySelector('.h-prompt').textContent = e.prompt;
    node.querySelector('.h-meta').textContent = [
      fmtDate(e.createdAt),
      e.params ? `${e.params.duration}s · ${e.params.resolution} · ${e.params.aspect_ratio}` : '',
      e.cost !== undefined ? fmtUSD(e.cost) : '',
      e.refs?.audios?.length ? `🎙️${e.refs.audios.length}` : '',
    ].filter(Boolean).join(' · ');

    node.querySelector('[data-act="view"]').hidden = false;
    node.querySelector('[data-act="download"]').hidden = !ok;
    node.addEventListener('click', (ev) => {
      const act = ev.target.closest('[data-act]')?.dataset.act;
      if (act) handleHistoryAction(act, e.taskId);
    });
    list.appendChild(node);
  }
}

async function handleHistoryAction(act, taskId) {
  const e = getHistory(taskId);
  if (!e) return;
  switch (act) {
    case 'reuse': {
      // Recharge prompt + paramètres + références encore valides.
      writeForm({ prompt: e.prompt, ...e.params });
      state.images = []; state.audios = [];
      const skipped = await restoreRefs(e.refs?.images, e.refs?.audios);
      renderMedia(); persistForm();
      toast(skipped ? `Prompt rechargé. ${skipped} référence(s) expirée(s) à ré-uploader.` : 'Prompt et références rechargés.', skipped ? 'warn' : 'ok', 6000);
      $('prompt').focus();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      break;
    }
    case 'view': {
      showJobCard(taskId);
      if (!TERMINAL.has(e.state)) { startPolling(taskId); break; }
      if (e.state === 'succeeded') {
        try { await ensureFreshVideoUrl(taskId); renderJob(); }
        catch (err) { toast(`Vidéo indisponible : ${explainError(err)}`, 'err'); }
      }
      break;
    }
    case 'download': downloadVideo(taskId); break;
    case 'delete':
      if (confirm('Supprimer cette entrée de l\'historique ? (la vidéo reste sur SpicyAPI jusqu\'à expiration)')) deleteHistory(taskId);
      break;
  }
}

/* =====================================================================
   13. PRESETS DE PROMPT
   ===================================================================== */
function savePresets() { store.set(CONFIG.STORAGE.presets, state.presets); renderPresets(); }

function renderPresets() {
  const bar = $('presetBar');
  bar.innerHTML = '';
  for (const p of state.presets) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip ${p.user ? 'user' : ''}`;
    b.title = p.text;
    b.innerHTML = `${escapeHtml(p.name)}${p.user ? '<span class="x" data-del title="Supprimer">✕</span>' : ''}`;
    b.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-del]')) {
        if (confirm(`Supprimer le preset « ${p.name} » ?`)) { state.presets = state.presets.filter((x) => x.id !== p.id); savePresets(); }
        return;
      }
      insertPreset(p.text);
    });
    bar.appendChild(b);
  }
}

/** Insère le texte du preset à la position du curseur (ou à la fin). */
function insertPreset(text) {
  const ta = $('prompt');
  const { selectionStart: s, selectionEnd: e, value } = ta;
  const atEnd = document.activeElement !== ta;
  const start = atEnd ? value.length : s;
  const end = atEnd ? value.length : e;
  const before = value.slice(0, start);
  const sep = before && !/\s$/.test(before) ? ' ' : '';
  ta.value = before + sep + text + value.slice(end);
  const pos = (before + sep + text).length;
  ta.focus();
  ta.setSelectionRange(pos, pos);
  updatePromptCount();
  persistForm();
}

function saveCurrentAsPreset() {
  const text = $('prompt').value.trim();
  if (!text) return toast('Écrivez d\'abord un prompt.', 'warn');
  const name = prompt('Nom du preset :', text.slice(0, 18));
  if (!name) return;
  state.presets.push({ id: uid(), name: name.trim().slice(0, 30), text, user: true });
  savePresets();
  toast('Preset enregistré.', 'ok');
}

function exportPresets() {
  const blob = new Blob([JSON.stringify(state.presets, null, 2)], { type: 'application/json' });
  const href = URL.createObjectURL(blob);
  triggerDownload(href, 'wan-presets.json');
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}

async function importPresets(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data)) throw new Error('format');
    const clean = data
      .filter((p) => p && typeof p.name === 'string' && typeof p.text === 'string')
      .map((p) => ({ id: uid(), name: p.name.slice(0, 30), text: p.text, user: true }));
    state.presets.push(...clean);
    savePresets();
    toast(`${clean.length} preset(s) importé(s).`, 'ok');
  } catch { toast('Fichier de presets invalide.', 'err'); }
}

/* =====================================================================
   14. RÉGLAGES (dialogue)
   ===================================================================== */
function openSettings() {
  $('settingsKey').value = state.apiKey;
  $('settingsKey').type = 'password';
  $('toggleKeyBtn').textContent = 'Afficher';
  $('confirmCostToggle').checked = state.settings.confirmCost;
  $('baseUrlInput').value = state.settings.baseUrl;
  const sel = $('modelSelect');
  sel.innerHTML = CONFIG.MODELS.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join('');
  sel.value = state.settings.model;
  $('settingsDialog').showModal();
}

function applySettingsFromDialog() {
  const prevModel = state.settings.model;
  const prevKey = state.apiKey;
  const key = $('settingsKey').value.trim();
  if (key && !key.startsWith('sk-spicy-')) toast('Attention : les clés SpicyAPI commencent par « sk-spicy- ».', 'warn');
  saveApiKey(key);
  state.settings.model = $('modelSelect').value;
  state.settings.confirmCost = $('confirmCostToggle').checked;
  state.settings.baseUrl = $('baseUrlInput').value.trim() || CONFIG.DEFAULT_BASE_URL;
  saveSettings();
  if (prevKey !== state.apiKey) refreshCredits({ silent: false });
  if (prevKey !== state.apiKey || prevModel !== state.settings.model) loadModelSchema();
  toast('Réglages enregistrés.', 'ok');
}

/* =====================================================================
   15. PWA : service worker + installation
   ===================================================================== */
function setupPWA() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW non enregistré :', e));
  }

  const btn = $('installBtn');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installEvent = e;
    btn.hidden = false;
  });
  window.addEventListener('appinstalled', () => { btn.hidden = true; toast('Application installée ✅', 'ok'); });

  // iOS Safari : pas de beforeinstallprompt → on affiche une aide.
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (isIOS && !standalone) btn.hidden = false;

  btn.addEventListener('click', async () => {
    if (state.installEvent) {
      state.installEvent.prompt();
      await state.installEvent.userChoice;
      state.installEvent = null;
      btn.hidden = true;
    } else {
      toast('Sur iPhone : bouton Partager ⎋ puis « Sur l\'écran d\'accueil ».', 'info', 7000);
    }
  });
}

/* =====================================================================
   16. INITIALISATION & ÉVÉNEMENTS
   ===================================================================== */
async function init() {
  // Consentement (une seule fois)
  if (!store.get(CONFIG.STORAGE.consent)) {
    const dlg = $('consentDialog');
    dlg.addEventListener('cancel', (e) => e.preventDefault()); // pas de fermeture par Échap
    dlg.addEventListener('close', () => store.set(CONFIG.STORAGE.consent, Date.now()), { once: true });
    dlg.showModal();
  }

  // Clé API
  $('keyCard').hidden = !!state.apiKey;
  $('keyForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('keyInput').value.trim();
    if (!key.startsWith('sk-spicy-')) toast('Les clés SpicyAPI commencent par « sk-spicy- ».', 'warn');
    saveApiKey(key);
    $('keyInput').value = '';
    refreshCredits({ silent: false }).then((b) => b && toast('Clé valide ✅', 'ok'));
    loadModelSchema();
  });

  // Médias
  setupDropzone('imageDrop', 'imageInput', 'image');
  setupDropzone('audioDrop', 'audioInput', 'audio');
  $('urlForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = $('urlInput').value.trim();
    if (!url) return;
    addRemote($('urlKind').value, url).then(() => ($('urlInput').value = ''));
  });
  // Coller une image depuis le presse-papier (desktop)
  document.addEventListener('paste', (e) => {
    if (e.target === $('prompt') || e.target.tagName === 'INPUT') return;
    const files = [...(e.clipboardData?.files || [])];
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    const auds = files.filter((f) => f.type.startsWith('audio/'));
    if (imgs.length) addFiles(imgs, 'image');
    if (auds.length) addFiles(auds, 'audio');
  });

  // Formulaire
  $('prompt').addEventListener('input', () => { updatePromptCount(); persistForm(); });
  document.querySelectorAll('input[type="radio"], #soundToggle, #seedInput, #expansionSelect')
    .forEach((el) => el.addEventListener('change', () => { updateCost(); persistForm(); }));
  $('clearPromptBtn').addEventListener('click', () => { $('prompt').value = ''; updatePromptCount(); persistForm(); $('prompt').focus(); });
  $('savePresetBtn').addEventListener('click', saveCurrentAsPreset);
  $('prompt').addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') generate(); });

  // Génération
  $('generateBtn').addEventListener('click', generate);
  $('downloadBtn').addEventListener('click', () => state.currentTaskId && downloadVideo(state.currentTaskId));
  $('openBtn').addEventListener('click', async () => {
    const url = state.currentTaskId && await ensureFreshVideoUrl(state.currentTaskId).catch(() => null);
    if (url) window.open(url, '_blank', 'noopener');
  });
  $('stopPollBtn').addEventListener('click', () => { stopPolling(state.currentTaskId); renderJob(); toast('Suivi arrêté (la tâche continue côté serveur).'); });

  // Historique
  $('clearHistoryBtn').addEventListener('click', () => {
    if (!confirm('Vider tout l\'historique local ?')) return;
    state.pollers.forEach((p) => p.stop()); state.pollers.clear();
    state.history = []; saveHistory(); renderHistory();
    $('jobCard').hidden = true; state.currentTaskId = null;
  });

  // Crédits
  $('creditsPill').addEventListener('click', () => refreshCredits({ silent: false }));

  // Réglages
  $('settingsBtn').addEventListener('click', openSettings);
  $('settingsDialog').addEventListener('close', () => {
    if ($('settingsDialog').returnValue === 'default') applySettingsFromDialog();
  });
  $('toggleKeyBtn').addEventListener('click', () => {
    const i = $('settingsKey');
    i.type = i.type === 'password' ? 'text' : 'password';
    $('toggleKeyBtn').textContent = i.type === 'password' ? 'Afficher' : 'Masquer';
  });
  $('forgetKeyBtn').addEventListener('click', () => {
    if (!confirm('Supprimer la clé API de ce navigateur ?')) return;
    saveApiKey(''); $('settingsKey').value = ''; refreshCredits();
    $('settingsDialog').close('cancel');
    toast('Clé supprimée.');
  });
  $('testKeyBtn').addEventListener('click', async () => {
    const prev = state.apiKey;
    state.apiKey = $('settingsKey').value.trim();
    const b = await refreshCredits({ silent: false });
    state.apiKey = prev;
    if (b) toast(`Clé valide — solde ${fmtUSD(b.available)}`, 'ok');
  });
  $('exportPresetsBtn').addEventListener('click', exportPresets);
  $('importPresetsInput').addEventListener('change', (e) => { if (e.target.files[0]) importPresets(e.target.files[0]); e.target.value = ''; });
  $('resetPresetsBtn').addEventListener('click', () => {
    if (!confirm('Remplacer tous les presets par ceux par défaut ?')) return;
    state.presets = DEFAULT_PRESETS.slice(); savePresets();
  });

  // Restaure le brouillon précédent
  const last = store.get(CONFIG.STORAGE.lastForm);
  if (last) {
    writeForm(last);
    await restoreRefs(last.images, last.audios);
  }

  $('modelLabel').textContent = currentModel().label;
  renderPresets();
  renderMedia();
  renderHistory();
  updatePromptCount();
  updateCost();
  setupPWA();

  // Reprend le suivi des tâches non terminées (ex. après fermeture de l'app)
  if (state.apiKey) {
    const active = state.history.filter((h) => !TERMINAL.has(h.state) && Date.now() - h.createdAt < 24 * 3600e3);
    active.forEach((h) => startPolling(h.taskId));
    if (active[0]) showJobCard(active[0].taskId);
    refreshCredits();
    loadModelSchema();
  }

  // Actualise le solde quand l'app revient au premier plan
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshCredits(); });
}

document.addEventListener('DOMContentLoaded', init);
