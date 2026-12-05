'use strict';

/*
 * Horaires écluse — version web.
 *
 * Même logique que les apps Android (module :shared) :
 *  - horaires : fichier JSON publié avec la page, deux créneaux par jour
 *    (am / pm), filtrés ici par date (plus de script PHP côté serveur) ;
 *  - météo et vent : Open-Meteo, condition dominante et vent établi max
 *    sur la fenêtre « sas ouvert » (à défaut, sur la journée) ;
 *  - rafraîchissement tant que la page est visible.
 */

// ─── Configuration ─────────────────────────────────────────────────────────

/**
 * Horaires publiés dans le même dépôt que la page. Chemin relatif, sans « / »
 * au début : fonctionne en local comme dans le sous-dossier de GitHub Pages.
 * Attention à la casse : le nom doit correspondre exactement au fichier.
 */
const FICHIER_HORAIRES = 'horaireEcluse.json';
const API_METEO = 'https://api.open-meteo.com/v1/forecast';

/** Écluse de Deauville (Calvados), à l'embouchure de la Touques. */
const LIEU = { latitude: 49.36, longitude: 0.07, fuseau: 'Europe/Paris' };

/** Horizon maximum accepté par Open-Meteo. */
const METEO_MAX_JOURS = 16;

const MINUTE = 60 * 1000;
/** Délai entre deux rafraîchissements tant que la page reste visible. */
const INTERVALLE_SUCCES = 15 * MINUTE;
/** Après un échec on réessaie plus vite : il se peut qu'on n'ait rien à montrer. */
const INTERVALLE_ECHEC = 1 * MINUTE;
/** En deçà de cet âge, revenir sur la page ne relance pas de requête. */
const FRAICHEUR = 5 * MINUTE;

// ─── Météo ─────────────────────────────────────────────────────────────────

/**
 * Conditions, de la plus clémente à la plus sévère. L'ordre départage deux
 * conditions aussi fréquentes l'une que l'autre : on retient la plus mauvaise.
 */
const METEO = [
  { icone: '☀️', libelle: 'Ensoleillé', codes: [0] },
  { icone: '🌤️', libelle: 'Peu nuageux', codes: [1] },
  { icone: '⛅', libelle: 'Nuageux', codes: [2] },
  { icone: '☁️', libelle: 'Couvert', codes: [3] },
  { icone: '🌫️', libelle: 'Brouillard', codes: [45, 48] },
  { icone: '🌦️', libelle: 'Bruine', codes: [51, 53, 55, 56, 57] },
  { icone: '🌧️', libelle: 'Pluie', codes: [61, 63, 65, 66, 67, 80, 81, 82] },
  { icone: '🌨️', libelle: 'Neige', codes: [71, 73, 75, 77, 85, 86] },
  { icone: '⛈️', libelle: 'Orage', codes: [95, 96, 99] },
].map((m, severite) => ({ ...m, severite }));

/** Code WMO → condition ; undefined pour un code inconnu plutôt qu'une icône inventée. */
function depuisCodeWmo(code) {
  return METEO.find((m) => m.codes.includes(code));
}

/** Condition dominante d'une série d'heures ; à égalité, la plus sévère. */
function dominante(conditions) {
  const compte = new Map();
  for (const c of conditions) compte.set(c, (compte.get(c) || 0) + 1);
  let meilleure;
  for (const [c, n] of compte) {
    const m = meilleure && compte.get(meilleure);
    if (!meilleure || n > m || (n === m && c.severite > meilleure.severite)) meilleure = c;
  }
  return meilleure;
}

// ─── Dates (chaînes ISO locales, sans fuseau) ──────────────────────────────

const pad = (n) => String(n).padStart(2, '0');

/** Date du jour au format AAAA-MM-JJ, à l'heure du navigateur. */
function aujourdhuiIso() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** AAAA-MM-JJ + n jours. Calcul en UTC : pas de piège de changement d'heure. */
function ajouterJours(iso, n) {
  const [a, m, j] = iso.split('-').map(Number);
  const d = new Date(Date.UTC(a, m - 1, j + n));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const formatJour = new Intl.DateTimeFormat('fr-FR', {
  weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
});
const formatMois = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function dateUtc(iso) {
  const [a, m, j] = iso.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, j));
}

/** « sam. 31 oct. » */
function libelleJour(iso) {
  return formatJour.format(dateUtc(iso));
}

/**
 * Heures couvertes par une fenêtre « sas ouvert », bornes arrondies à l'heure,
 * sous forme de clés `AAAA-MM-JJTHH:00` (format horaire d'Open-Meteo).
 * Une fenêtre qui finit avant de commencer déborde sur le lendemain (marée de
 * nuit). Sans aucune borne la fenêtre est inconnue : liste vide.
 */
function heuresFenetre(jour, de, a) {
  if (!de && !a) return [];
  const [an, mo, jo] = jour.split('-').map(Number);
  const heure = (hhmm, defaut) => (hhmm ? Number(hhmm.slice(0, 2)) : defaut);
  const debut = Date.UTC(an, mo - 1, jo, heure(de, 0));
  let fin = Date.UTC(an, mo - 1, jo, heure(a, 23));
  if (fin < debut) fin += 24 * 60 * MINUTE;
  const cles = [];
  for (let t = debut; t <= fin; t += 60 * MINUTE) {
    const d = new Date(t);
    cles.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:00`);
  }
  return cles;
}

// ─── Accès aux données ─────────────────────────────────────────────────────

async function telechargerJson(url) {
  const reponse = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!reponse.ok) throw new Error(`Réponse HTTP ${reponse.status}`);
  try {
    return await reponse.json();
  } catch {
    throw new Error('Données reçues invalides (JSON illisible)');
  }
}

/** Nettoie une heure ; null pour les remplisseurs type « - ». */
function heure(brut) {
  const v = String(brut ?? '').trim();
  return /^[\s\-–]*$/.test(v) ? null : v;
}

function creneau(entree, suffixe) {
  const ouverture = heure(entree[`ouvertureSas_${suffixe}`]);
  const fermeture = heure(entree[`fermetureSas_${suffixe}`]);
  if (!ouverture && !fermeture) return null;

  const sasDe = heure(entree[`portesOuvertesDe_${suffixe}`]);
  const sasA = heure(entree[`portesOuvertesJusqua_${suffixe}`]);
  let sasOuvert = '—';
  if (sasDe && sasA) sasOuvert = `${sasDe}–${sasA}`;
  else if (sasDe) sasOuvert = `dès ${sasDe}`;
  else if (sasA) sasOuvert = `jusqu'à ${sasA}`;

  const coef = parseInt(String(entree[`coef_${suffixe}`] ?? '').trim(), 10);
  return {
    coef: Number.isNaN(coef) ? null : coef,
    debut: ouverture || '—',
    fin: fermeture || '—',
    sasOuvert,
    sasDe,
    sasA,
  };
}

/**
 * Horaires publiés d'aujourd'hui à dans un an (même fenêtre qu'avec l'ancien
 * script PHP). Le fichier complet est chargé puis filtré ici : les dates
 * AAAA-MM-JJ se comparent directement comme des chaînes.
 */
async function chargerHoraires() {
  const debut = aujourdhuiIso();
  const fin = ajouterJours(debut, 366);
  // `?v=` contourne les caches (navigateur, GitHub Pages) : on lit toujours la
  // dernière version publiée. Le service worker laisse passer ces requêtes.
  const racine = await telechargerJson(`${FICHIER_HORAIRES}?v=${Date.now()}`);
  if (!racine || typeof racine !== 'object' || Array.isArray(racine)) {
    throw new Error('Fichier des horaires invalide');
  }
  return Object.keys(racine)
    .filter((cle) => /^\d{4}-\d{2}-\d{2}$/.test(cle) && cle >= debut && cle <= fin)
    .sort()
    .map((date) => ({
      date,
      creneaux: [creneau(racine[date], 'am'), creneau(racine[date], 'pm')].filter(Boolean),
    }));
}

/** Apparie le tableau `time` d'un bloc Open-Meteo avec l'une de ses mesures. */
function serie(bloc, champ, valeur) {
  const table = new Map();
  const instants = bloc?.time;
  const mesures = bloc?.[champ];
  if (!instants || !mesures) return table;
  for (let i = 0; i < Math.min(instants.length, mesures.length); i++) {
    if (mesures[i] == null) continue;
    const v = valeur(mesures[i]);
    if (v != null) table.set(instants[i], v);
  }
  return table;
}

async function chargerMeteo() {
  const url = `${API_METEO}?latitude=${LIEU.latitude}&longitude=${LIEU.longitude}`
    + '&hourly=weather_code,wind_speed_10m'
    + '&daily=weather_code,wind_speed_10m_max'
    + '&wind_speed_unit=kn'
    + `&timezone=${encodeURIComponent(LIEU.fuseau)}`
    + `&forecast_days=${METEO_MAX_JOURS}`;
  const r = await telechargerJson(url);
  if (r.error) throw new Error(r.reason || 'Réponse invalide du service météo');
  return {
    parHeure: serie(r.hourly, 'weather_code', depuisCodeWmo),
    parJour: serie(r.daily, 'weather_code', depuisCodeWmo),
    ventParHeure: serie(r.hourly, 'wind_speed_10m', Number),
    // C'est bien le vent établi ; les rafales sont volontairement écartées.
    ventMaxParJour: serie(r.daily, 'wind_speed_10m_max', (v) => Math.round(v)),
  };
}

/**
 * Horaires complétés de la météo et du vent de chaque créneau. La météo est un
 * complément : si elle est indisponible, on affiche les horaires sans elle.
 */
async function chargerTout() {
  const [jours, meteo] = await Promise.all([
    chargerHoraires(),
    chargerMeteo().catch(() => null),
  ]);
  if (!meteo) return jours;
  for (const jour of jours) {
    for (const c of jour.creneaux) {
      const heures = heuresFenetre(jour.date, c.sasDe, c.sasA);
      c.meteo = dominante(heures.map((h) => meteo.parHeure.get(h)).filter(Boolean))
        ?? meteo.parJour.get(jour.date);
      const vents = heures.map((h) => meteo.ventParHeure.get(h)).filter((v) => v != null);
      c.ventMaxNds = vents.length ? Math.round(Math.max(...vents)) : meteo.ventMaxParJour.get(jour.date);
    }
  }
  return jours;
}

// ─── Affichage ─────────────────────────────────────────────────────────────

const contenu = document.getElementById('contenu');
const btnCalendrier = document.getElementById('btn-calendrier');
const btnRafraichir = document.getElementById('btn-rafraichir');

/** Petit constructeur DOM : les données ne passent jamais par innerHTML. */
function el(balise, attrs = {}, ...enfants) {
  const n = document.createElement(balise);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else n.setAttribute(k, v);
  }
  for (const e of enfants) if (e != null) n.append(e);
  return n;
}

function mesure(valeur, unite) {
  return el('div', { class: 'mesure' },
    el('span', { class: 'valeur' }, valeur),
    el('span', { class: 'unite' }, unite));
}

function vueCreneau(c) {
  return el('div', { class: 'creneau' },
    el('div', { class: 'ligne' },
      el('span', { class: 'heures' }, `${c.debut} → ${c.fin}`),
      el('span', { class: 'coef' }, `Coef ${c.coef ?? '-'}`)),
    el('div', { class: 'etiquette' }, 'Sas ouvert'),
    el('div', { class: 'ligne' },
      el('span', { class: 'sas' }, c.sasOuvert),
      // Rien au-delà de l'horizon des prévisions : mieux vaut aucune
      // indication qu'une météo inventée.
      c.meteo ? mesure(c.meteo.icone, c.meteo.libelle) : null,
      c.ventMaxNds != null ? mesure(String(c.ventMaxNds), 'nds') : null));
}

function vueJour(jour, aujourdhui) {
  const estAujourdhui = jour.date === aujourdhui;
  const carte = el('section', {
    class: estAujourdhui ? 'jour aujourdhui' : 'jour',
    id: `jour-${jour.date}`,
  }, el('h2', {}, estAujourdhui ? `Aujourd'hui · ${libelleJour(jour.date)}` : libelleJour(jour.date)));
  if (!jour.creneaux.length) {
    carte.append(el('p', { class: 'vide' }, 'Aucunes données disponibles'));
  }
  jour.creneaux.forEach((c, i) => {
    if (i > 0) carte.append(el('hr'));
    carte.append(vueCreneau(c));
  });
  return carte;
}

function afficher() {
  btnCalendrier.disabled = etat.type !== 'succes' || etat.jours.length === 0;
  btnRafraichir.classList.toggle('tourne', enCours && etat.type === 'succes');
  btnRafraichir.disabled = enCours;

  if (etat.type === 'chargement') {
    contenu.replaceChildren(el('div', { class: 'centre' },
      el('div', { class: 'roue', role: 'status', 'aria-label': 'Chargement' })));
    return;
  }
  if (etat.type === 'erreur') {
    const bouton = el('button', { class: 'texte', type: 'button' }, 'Réessayer');
    bouton.disabled = enCours;
    bouton.addEventListener('click', () => cycle(true));
    contenu.replaceChildren(el('div', { class: 'centre' },
      el('p', { class: 'erreur' }, etat.message), bouton));
    return;
  }
  if (!etat.jours.length) {
    contenu.replaceChildren(el('div', { class: 'centre' }, 'Aucun horaire publié pour le moment.'));
    return;
  }
  // On garde la position de lecture lors d'un rafraîchissement automatique.
  const defilement = window.scrollY;
  const aujourdhui = aujourdhuiIso();
  contenu.replaceChildren(el('div', { class: 'grille' },
    ...etat.jours.map((j) => vueJour(j, aujourdhui)),
    el('p', { class: 'note' }, `Météo et vent : Open-Meteo, sur ${METEO_MAX_JOURS} jours au plus.`)));
  window.scrollTo(0, defilement);
}

// ─── Chargement et rafraîchissement ────────────────────────────────────────

let etat = { type: 'chargement' };
let enCours = false;
let derniereReussite = 0;
let minuterie = null;

/**
 * Un échec ponctuel n'efface pas une liste déjà affichée : mieux vaut des
 * horaires un peu datés qu'une erreur. L'erreur n'est montrée que s'il n'y a
 * rien d'autre à montrer.
 */
async function charger() {
  enCours = true;
  afficher();
  try {
    etat = { type: 'succes', jours: await chargerTout() };
    derniereReussite = Date.now();
  } catch (e) {
    if (etat.type !== 'succes') {
      etat = { type: 'erreur', message: e.message || 'Impossible de récupérer les horaires' };
    }
  } finally {
    enCours = false;
    afficher();
  }
}

/**
 * Charge si nécessaire, puis programme le prochain passage. Rien ne tourne
 * quand la page est cachée : inutile d'interroger les serveurs pour un onglet
 * que personne ne regarde.
 */
async function cycle(force) {
  clearTimeout(minuterie);
  if (document.hidden || enCours) return;
  const age = Date.now() - derniereReussite;
  if (force || etat.type !== 'succes' || age >= FRAICHEUR) await charger();
  if (!document.hidden) {
    minuterie = setTimeout(() => cycle(false),
      etat.type === 'succes' ? INTERVALLE_SUCCES : INTERVALLE_ECHEC);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(minuterie);
  else cycle(false);
});
btnRafraichir.addEventListener('click', () => cycle(true));

// ─── Calendrier ────────────────────────────────────────────────────────────

const dialog = document.getElementById('calendrier');
const calMois = document.getElementById('cal-mois');
const calJours = document.getElementById('cal-jours');
const calPrec = document.getElementById('cal-prec');
const calSuiv = document.getElementById('cal-suiv');
let moisAffiche = ''; // AAAA-MM

function datesPubliees() {
  return etat.type === 'succes' ? etat.jours.map((j) => j.date) : [];
}

function dessinerMois() {
  const dates = new Set(datesPubliees());
  const triees = [...dates].sort();
  const [a, m] = moisAffiche.split('-').map(Number);
  calMois.textContent = formatMois.format(new Date(Date.UTC(a, m - 1, 1)));
  calPrec.disabled = moisAffiche <= triees[0].slice(0, 7);
  calSuiv.disabled = moisAffiche >= triees[triees.length - 1].slice(0, 7);

  const aujourdhui = aujourdhuiIso();
  // Semaine commençant le lundi.
  const decalage = (new Date(Date.UTC(a, m - 1, 1)).getUTCDay() + 6) % 7;
  const nbJours = new Date(Date.UTC(a, m, 0)).getUTCDate();
  const cases = [];
  for (let i = 0; i < decalage; i++) cases.push(el('span'));
  for (let j = 1; j <= nbJours; j++) {
    const iso = `${moisAffiche}-${pad(j)}`;
    const b = el('button', {
      type: 'button',
      class: iso === aujourdhui ? 'aujourdhui' : '',
      'aria-label': libelleJour(iso),
    }, String(j));
    // Seules les dates publiées sont cliquables.
    b.disabled = !dates.has(iso);
    b.addEventListener('click', () => allerA(iso));
    cases.push(b);
  }
  // Toujours six semaines : la fenêtre garde la même hauteur d'un mois à
  // l'autre, les flèches ne bougent pas sous le doigt.
  while (cases.length < 42) cases.push(el('span'));
  calJours.replaceChildren(...cases);
}

function changerMois(delta) {
  const [a, m] = moisAffiche.split('-').map(Number);
  const d = new Date(Date.UTC(a, m - 1 + delta, 1));
  moisAffiche = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  dessinerMois();
}

function ouvrirCalendrier() {
  const dates = datesPubliees();
  if (!dates.length) return;
  moisAffiche = dates[0].slice(0, 7);
  dessinerMois();
  dialog.showModal();
}

function allerA(iso) {
  dialog.close();
  document.getElementById(`jour-${iso}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

btnCalendrier.addEventListener('click', ouvrirCalendrier);
calPrec.addEventListener('click', () => changerMois(-1));
calSuiv.addEventListener('click', () => changerMois(1));
document.getElementById('cal-annuler').addEventListener('click', () => dialog.close());
// Revient au jour même ; s'il n'est pas publié, au premier jour à venir.
document.getElementById('cal-aujourdhui').addEventListener('click', () => {
  const dates = datesPubliees();
  const aujourdhui = aujourdhuiIso();
  allerA(dates.find((d) => d >= aujourdhui) ?? dates[dates.length - 1]);
});
// Un clic hors de la fenêtre (sur le fond assombri) ferme sans choisir ;
// la touche Échap est gérée nativement par <dialog>.
dialog.addEventListener('click', (e) => {
  if (e.target !== dialog) return;
  // La cible vaut aussi `dialog` pour un clic dans sa marge intérieure :
  // on vérifie que le clic tombe bien hors du cadre.
  const r = dialog.getBoundingClientRect();
  const dehors = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  if (dehors) dialog.close();
});

// ─── Démarrage ─────────────────────────────────────────────────────────────

cycle(true);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
