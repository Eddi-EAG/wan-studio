# Wan Studio · SpicyAPI

Wan Studio est une application web installable (PWA) qui tourne entièrement dans le navigateur. Elle sert d'interface à **SpicyAPI** pour le modèle **Wan 3.0 Reference-to-Video** : on lui donne des images de référence (visage), un audio de référence (par exemple une voix exportée d'ElevenLabs) et un prompt, et elle génère une vidéo.

Il n'y a pas de backend : le navigateur appelle directement `https://api.spicyapi.ai`, qui autorise les appels cross-origin (CORS `*`).

> **Usage responsable.** Utilisez uniquement votre propre visage et votre propre voix, ceux d'adultes qui ont donné leur accord explicite, ou des personnages fictifs. Créer du contenu intime d'une personne réelle sans son consentement est illégal dans la plupart des pays, et interdit par les CGU de SpicyAPI et d'ElevenLabs.

---

## Structure

```
.
├── index.html              # Interface (HTML sémantique, dialogues, templates)
├── style.css               # Dark mode forcé, mobile-first, aucune dépendance
├── app.js                  # Toute la logique : API, upload, polling, historique, presets, PWA
├── sw.js                   # Service worker (met en cache l'app, jamais l'API)
├── manifest.webmanifest    # Manifest PWA
├── icons/                  # Icônes PWA (SVG + PNG 180/192/512 + maskable)
├── .gitignore
└── README.md
```

## Fonctionnalités

| Domaine | Détail |
|---|---|
| Clé API | Collée une fois, stockée dans le `localStorage`, testable et supprimable dans les Réglages |
| Références | Jusqu'à 10 images (JPEG/PNG/WebP/GIF, 10 Mo chacune) et 5 audios (MP3/WAV, **15 s au total**). Glisser-déposer, prévisualisation, lecteur audio, jauge de durée, ajout par URL `https://` ou `spicy://` |
| Paramètres | Durée 5/10/12/15 s · 480p/720p/1080p · 9:16, 3:4, 1:1, 16:9 · **Sound** activé par défaut · seed · prompt expansion |
| Coût | Estimation locale en direct, puis **devis officiel** (`/jobs/quote`) avec confirmation avant débit (désactivable) |
| Suivi | Étapes Upload → En file → En cours → Terminé, chronomètre, polling avec backoff (2 s → 10 s), reprise après fermeture de l'app, notification et vibration à la fin |
| Résultat | Lecteur vidéo, téléchargement MP4, ouverture dans un onglet |
| Historique | Les 60 dernières générations (prompt, paramètres, coût, miniature). **Relancer** recharge le prompt, les paramètres et les références encore valides (moins de 20 h) |
| Presets | Briques de prompt cliquables, plus vos propres presets (enregistrer, supprimer, export/import JSON) |
| Crédits | Solde USD affiché en haut, actualisé après chaque génération |
| PWA | Installable sur Android, iOS et desktop, démarre hors-ligne |

## Comment l'app parle à l'API

Tous les appels passent par `https://api.spicyapi.ai` avec l'en-tête `Authorization: Bearer sk-spicy-…`. Les réponses ont la forme `{ code, msg, data }`.

| Étape | Endpoint |
|---|---|
| 1. Ticket d'upload | `POST /api/v1/common/upload-url` `{ contentType, bytes }` |
| 2. Envoi du fichier | `PUT <uploadUrl>` (URL présignée, sans clé API) |
| 3. Validation | `POST /api/v1/files/{fileId}/commit` → `uri: "spicy://f/fil_…"` |
| 4. Devis | `POST /api/v1/jobs/quote` `{ model, input }` |
| 5. Lancement | `POST /api/v1/jobs/createTask` `{ model, input, quoteId }` + `Idempotency-Key` |
| 6. Suivi | `GET /api/v1/jobs/recordInfo?taskId=…` (`queued` → `running` → `succeeded` / `failed`) |
| 7. Téléchargement | `POST /api/v1/common/download-url` `{ taskId, download: true }` |
| Solde | `GET /api/v1/chat/credit` |

Exemple d'objet `input` envoyé pour `alibaba/wan-3.0/reference-to-video` :

```json
{
  "prompt": "…",
  "duration_seconds": 10,
  "resolution": "720p",
  "aspect_ratio": "9:16",
  "generate_audio": true,
  "reference_image_urls": ["spicy://f/fil_abc"],
  "reference_audio_urls": ["spicy://f/fil_def"]
}
```

L'audio est donc envoyé comme fichier uploadé, et son URI `spicy://` est passée dans `reference_audio_urls`. Il n'y a pas de base64. Les fichiers uploadés restent disponibles 24 h ; l'app les réutilise automatiquement pendant 20 h, sans les renvoyer.

**Modèles disponibles** (Réglages → Modèle) :

- `alibaba/wan-3.0/reference-to-video`, le modèle par défaut. Environ 0,045 / 0,09 / 0,18 $ par seconde en 480p / 720p / 1080p.
- `alibaba/wan-3.0-prime/reference-to-video`, une version plus chère. Je n'ai pas pu confirmer ses prix ; le devis officiel affiché au lancement fait foi.

---

## Installation en local

Une PWA ne fonctionne pas en ouvrant `index.html` par double-clic : il faut un petit serveur local (localhost est accepté comme contexte sécurisé).

```powershell
cd C:\chemin\vers\InterfaceAPI
```

```powershell
python -m http.server 8080
```

ou, avec Node :

```powershell
npx serve -l 8080 .
```

Ouvrez ensuite <http://localhost:8080>, collez votre clé `sk-spicy-…` et c'est prêt.

## Dépôt GitHub privé

```powershell
git init
```

```powershell
git add .
```

```powershell
git commit -m "Wan Studio: initial commit"
```

```powershell
gh repo create wan-studio --private --source . --push
```

Sans le CLI `gh`, créez un dépôt **privé** vide sur github.com, puis :

```powershell
git remote add origin https://github.com/<votre-compte>/wan-studio.git
```

```powershell
git push -u origin main
```

## Déploiement HTTPS (nécessaire pour l'installation sur téléphone)

Le site est 100 % statique : il n'y a ni build ni variable d'environnement. Tous ces hébergeurs gratuits acceptent un dépôt privé :

| Hébergeur | Étapes |
|---|---|
| **Cloudflare Pages** | Dashboard → Workers & Pages → Create → Pages → Connect to Git → choisir le dépôt. Framework : *None*, build command : vide, output : `/` |
| **Netlify** | Add new site → Import from Git → dépôt → *Publish directory* : `.` |
| **Vercel** | New Project → Import → Framework *Other*, sans build |
| **GitHub Pages** | Settings → Pages → *Deploy from branch* `main` / root. Sur un dépôt **privé**, GitHub Pages demande un plan payant (Pro/Team) |

> **Conseil.** Votre clé API n'est jamais incluse dans le code : elle reste dans le navigateur de chaque appareil. L'URL publique de l'app ne donne donc pas accès à votre solde. Pour que personne d'autre ne voie l'interface, protégez quand même le site (Cloudflare Access, mot de passe Netlify, ou Vercel Deployment Protection).

### Installer l'app sur le téléphone

- **Android (Chrome)** : ouvrez l'URL, puis touchez l'icône ⤓ dans l'en-tête ou Menu ⋮ → *Installer l'application*.
- **iPhone (Safari)** : bouton Partager → *Sur l'écran d'accueil*.

### Publier une mise à jour

Modifiez le code, puis incrémentez `CACHE_VERSION` dans `sw.js` (par exemple `wan-studio-v2`) avant de pousser. Sans ça, les téléphones peuvent continuer à afficher l'ancienne version en cache.

---

## Personnalisation

- **Presets** : les presets par défaut sont dans `DEFAULT_PRESETS`, en haut de `app.js`. Le plus simple est de créer les vôtres depuis l'interface (« + Enregistrer comme preset »), puis de les exporter en JSON pour les retrouver sur un autre appareil.
- **Modèles et prix** : voir `CONFIG.MODELS` dans `app.js`.
- **Limites** : voir `CONFIG.LIMITS` (nombre de références, durée audio, tailles).
- **Proxy** : l'URL de base de l'API se change dans Réglages → Avancé, si vous passez par un proxy.

## Dépannage

| Symptôme | Cause et solution |
|---|---|
| `Clé API invalide` | La clé doit commencer par `sk-spicy-`. Testez-la dans Réglages → Avancé |
| `Solde insuffisant` (40201) | Rechargez votre compte SpicyAPI |
| `E-mail non vérifié` (40310) | Vérifiez l'adresse e-mail du compte SpicyAPI |
| `Combinaison non supportée` (40004) | Changez de durée, de résolution ou de format, ou réduisez les références |
| Audio refusé | MP3 ou WAV uniquement, 15 s au total pour tous les audios. Coupez l'extrait ElevenLabs |
| « Référence expirée » en relançant | Les uploads expirent après 24 h : ré-ajoutez le fichier |
| Vidéo d'historique qui ne se lit plus | Les URL signées expirent après 20 min ; « Voir » en génère une nouvelle. Les vidéos restent stockées environ 14 jours chez SpicyAPI : téléchargez-les |
| L'app ne se met pas à jour sur mobile | Incrémentez `CACHE_VERSION` dans `sw.js`, puis fermez et rouvrez l'app |

Documentation officielle : <https://docs.spicyapi.ai>
