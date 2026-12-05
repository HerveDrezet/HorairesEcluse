// Service worker minimal : permet l'installation et l'ouverture hors ligne de
// l'interface. Les fichiers de l'app sont pris sur le réseau en priorité (pour
// recevoir les mises à jour), le cache ne sert qu'en secours. Les données
// (horaires, météo) ne sont jamais mises en cache ici.
const CACHE = 'ecluse-v1';
const FICHIERS = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'manifest.webmanifest',
  'icons/ecluse_192.png',
  'icons/ecluse_512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FICHIERS)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((cles) => Promise.all(cles.filter((c) => c !== CACHE).map((c) => caches.delete(c))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Hors app : autre site, requête avec paramètres ou script PHP (l'API des
  // horaires peut être servie depuis le même NAS) → laissé au navigateur.
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.search || url.pathname.endsWith('.php')) return;
  e.respondWith(
    fetch(e.request)
      .then((reponse) => {
        const copie = reponse.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copie));
        return reponse;
      })
      .catch(() => caches.match(e.request)),
  );
});
