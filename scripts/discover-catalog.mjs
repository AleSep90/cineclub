import fs from 'node:fs/promises';
import fsNative from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

const ROOT = process.cwd();
const SOURCE = 'https://v3-cinemeta.strem.io';
const OUTPUT = path.join(ROOT, 'data', 'catalog');
const OPPORTUNITY_CHECKS_PATH = path.join(OUTPUT, 'opportunity-checks.json');
const MAX_OPPORTUNITY_CHECKS_PER_RUN = 500;
const TMP_DIR = '/tmp/cineclub-imdb-datasets';
const PAGE_SIZE = 50;
const SOURCE_PAGE_SIZE = 50;
const MAX_SOURCE_PAGES_PER_YEAR = 30;
const CONCURRENCY = 4;
const JUSTWATCH_ENDPOINT = 'https://apis.justwatch.com/graphql';
const CURRENT_YEAR = new Date().getUTCFullYear();
const TYPES = ['movie', 'series'];
const THRESHOLDS = { movie: 6.0, series: 6.7 };

const ANIMATION_EXCEPTIONS = new Set([
  'arcane', 'love death robots', 'secret level', 'the animatrix',
  'predator killer of killers', 'blue eye samurai', 'primal', 'spawn',
  'castlevania', 'pantheon', 'scavengers reign', 'the legend of vox machina',
  'invincible', 'rick and morty', 'south park', 'avatar the last airbender'
]);
const JAPANESE_ANIME_PATTERN = /(attack on titan|death note|fullmetal alchemist|one piece|vinland saga|steel ball run|jojo|demon slayer|kimetsu no yaiba|jujutsu kaisen|my hero academia|naruto|dragon ball|bleach|tokyo ghoul|chainsaw man|solo leveling|hunter x hunter|cowboy bebop|steins gate|your name|spirited away|princess mononoke)/i;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function slug(value) {
  return norm(value).replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '') || 'sin-clasificar';
}
function yearOf(item) {
  const n = Number(item.firstYear || String(item.year || '').match(/(19|20)\d{2}/)?.[0] || 0);
  return Number.isFinite(n) ? n : 0;
}
function decadeOf(item) {
  const year = yearOf(item);
  return year ? (Math.floor(year / 10) * 10) + 's' : 'Sin década';
}
function validImdbId(id) { return /^tt\d+$/.test(String(id || '')); }

const JUSTWATCH_QUERY = `
query VerifyReception($searchTitlesFilter: TitleFilter!, $country: Country!, $language: Language!, $first: Int!, $filter: OfferFilter!) {
  popularTitles(country: $country, filter: $searchTitlesFilter, first: $first, sortBy: POPULAR, sortRandomSeed: 0, offset: 0) {
    edges {
      node {
        id objectType
        content(country: $country, language: $language) {
          title originalReleaseYear
          ... on MovieOrShowContent {
            externalIds { imdbId }
            scoring { imdbScore imdbVotes tmdbPopularity tmdbScore tomatoMeter certifiedFresh jwRating }
          }
        }
      }
    }
  }
}`;

function receptionEvidence(scoring = {}) {
  const evidence = [];
  const tomato = Number(scoring.tomatoMeter);
  const tmdb = Number(scoring.tmdbScore);
  const popularity = Number(scoring.tmdbPopularity);
  const jw = Number(scoring.jwRating);
  const certified = scoring.certifiedFresh === true ||
    /certified.?fresh/i.test(String(scoring.certifiedFresh || ''));
  if (certified) evidence.push('Rotten Tomatoes: Certified Fresh');
  if (Number.isFinite(tomato) && tomato >= 65) evidence.push('Crítica Rotten Tomatoes: ' + Math.round(tomato) + '%');
  if (Number.isFinite(tmdb) && tmdb >= 6.8 && Number.isFinite(popularity) && popularity >= 1) {
    evidence.push('Valoración del público TMDB: ' + tmdb.toFixed(1) + '/10');
  }
  if (Number.isFinite(jw) && jw >= 7.0) evidence.push('Valoración de usuarios JustWatch: ' + jw.toFixed(1) + '/10');
  return [...new Set(evidence)];
}

function justWatchMatches(item, node) {
  const content = node?.content || {};
  const expectedType = item.type === 'movie' ? 'MOVIE' : 'SHOW';
  if (String(node?.objectType || '').toUpperCase() !== expectedType) return false;
  const expectedImdb = item.imdbId;
  const actualImdb = content.externalIds?.imdbId || '';
  if (expectedImdb && actualImdb === expectedImdb) return true;
  const actualYear = Number(content.originalReleaseYear || 0);
  if (yearOf(item) && actualYear && yearOf(item) !== actualYear) return false;
  return norm(content.title) === norm(item.originalTitle || item.title);
}

async function verifyOpportunity(item) {
  const expectedType = item.type === 'movie' ? 'MOVIE' : 'SHOW';
  const title = item.originalTitle || item.title;
  const year = yearOf(item);
  const variables = {
    searchTitlesFilter: {
      searchQuery: title,
      packages: null,
      includeTitlesWithoutUrl: true,
      objectTypes: [expectedType],
      releaseYear: year ? { min: year, max: year } : {}
    },
    country: 'AR',
    language: 'es',
    first: 20,
    filter: { bestOnly: false }
  };
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(JUSTWATCH_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://www.justwatch.com',
          referer: 'https://www.justwatch.com/',
          'user-agent': 'Mozilla/5.0 CineclubCatalogBot/1.0'
        },
        body: JSON.stringify({ operationName: 'VerifyReception', query: JUSTWATCH_QUERY, variables }),
        signal: AbortSignal.timeout(15000)
      });
      if (response.status === 429 || response.status >= 500) throw new Error('JustWatch HTTP ' + response.status);
      if (!response.ok) throw new Error('JustWatch HTTP ' + response.status);
      const payload = await response.json();
      if (payload.errors?.length) throw new Error(payload.errors.map(error => error.message).join('; '));
      const nodes = (payload.data?.popularTitles?.edges || []).map(edge => edge.node).filter(Boolean);
      const selected = nodes.find(node => justWatchMatches(item, node));
      if (!selected) return [];
      return receptionEvidence(selected.content?.scoring || {});
    } catch (error) {
      lastError = error;
      if (attempt < 2) await delay(900 * (attempt + 1));
    }
  }
  throw lastError || new Error('No se pudo verificar recepción positiva.');
}

async function readOpportunityChecks() {
  try {
    const data = JSON.parse(await fs.readFile(OPPORTUNITY_CHECKS_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

async function verifyOpportunities(candidates) {
  const checks = await readOpportunityChecks();
  const now = Date.now();
  const freshnessMs = 90 * 24 * 60 * 60 * 1000;
  const pending = candidates.filter(item => {
    const record = checks[item.imdbId];
    const checkedAt = Date.parse(record?.checkedAt || '');
    return !Number.isFinite(checkedAt) || now - checkedAt > freshnessMs;
  }).sort((a, b) =>
    Number(b.imdbVotes || 0) - Number(a.imdbVotes || 0) ||
    Number(b.rating || 0) - Number(a.rating || 0)
  );

  const batch = pending.slice(0, MAX_OPPORTUNITY_CHECKS_PER_RUN);
  console.log('[Dales una oportunidad] ' + candidates.length + ' candidatos totales; ' +
    batch.length + ' se revisan en esta ejecución; ' +
    Math.max(0, pending.length - batch.length) + ' quedan en cola.');

  let cursor = 0;
  let checked = 0;
  let failed = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (cursor < batch.length) {
      const item = batch[cursor++];
      try {
        const evidence = await verifyOpportunity(item);
        checks[item.imdbId] = {
          checkedAt: new Date().toISOString(),
          evidence,
          title: item.title,
          year: item.firstYear,
          type: item.type,
          rating: item.rating
        };
        checked++;
      } catch (error) {
        failed++;
        console.warn('[JustWatch] No se pudo verificar ' + item.title + ': ' + error.message);
      }
      await delay(300);
      if ((checked + failed) % 25 === 0) {
        console.log('[Dales una oportunidad] Revisados esta vez: ' + (checked + failed) +
          '/' + batch.length + ' · errores: ' + failed);
      }
    }
  });
  await Promise.all(workers);

  const verified = candidates.filter(item => {
    const evidence = checks[item.imdbId]?.evidence;
    return Array.isArray(evidence) && evidence.length > 0;
  }).map(item => {
    const evidence = checks[item.imdbId].evidence;
    return {
      ...item,
      opportunity: true,
      opportunityCandidate: false,
      positiveReceptionEvidence: evidence,
      note: 'IMDb ' + Number(item.rating).toFixed(1) +
        '/10. Recepción positiva verificada: ' + evidence.join('; ') + '.'
    };
  });

  await fs.mkdir(OUTPUT, { recursive: true });
  await fs.writeFile(OPPORTUNITY_CHECKS_PATH, JSON.stringify(checks) + '\\n');
  console.log('[Dales una oportunidad] Consultas correctas esta vez: ' + checked +
    '; consultas fallidas: ' + failed +
    '; títulos con evidencia positiva acumulada: ' + verified.length +
    '; candidatos pendientes de primera revisión: ' +
    Math.max(0, pending.length - batch.length) + '.');
  return verified;
}

async function downloadImdbDataset(filename) {
  await fs.mkdir(TMP_DIR, { recursive: true });
  const target = path.join(TMP_DIR, filename);
  const url = 'https://datasets.imdbws.com/' + filename;
  console.log('[IMDb] Descargando ' + filename + '…');
  const response = await fetch(url, { signal: AbortSignal.timeout(12 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error('IMDb dataset HTTP ' + response.status + ' para ' + filename);
  await pipeline(Readable.fromWeb(response.body), fsNative.createWriteStream(target));
  console.log('[IMDb] Descarga completa: ' + filename);
  return target;
}

async function forEachGzipLine(filename, callback) {
  const input = fsNative.createReadStream(filename).pipe(createGunzip());
  const lines = createInterface({ input, crlfDelay: Infinity });
  let row = 0;
  for await (const line of lines) {
    if (!row++) continue;
    callback(line);
  }
}

function normalizeImdbDatasetItem(basic, rating, votes) {
  const type = basic.titleType === 'movie' ? 'movie' : 'series';
  const threshold = THRESHOLDS[type];
  const year = Number(basic.startYear);
  const score = Number(rating);
  if (!basic.tconst || !validImdbId(basic.tconst) || !basic.primaryTitle ||
      !Number.isFinite(score) || year < 1990 || year > CURRENT_YEAR || score < 5.5) return null;

  const genres = basic.genres && basic.genres !== '\\N'
    ? basic.genres.split(',').filter(Boolean) : [];
  const isAnimated = genres.some(genre => /animation|animaci[oó]n/i.test(genre));
  const titleForAnimeCheck = basic.primaryTitle + ' ' + basic.originalTitle;
  const titleNormalized = norm(titleForAnimeCheck);
  const animationException = [...ANIMATION_EXCEPTIONS].some(name =>
    titleNormalized === norm(name) || titleNormalized.includes(norm(name)));
  if (isAnimated && JAPANESE_ANIME_PATTERN.test(titleForAnimeCheck) && !animationException) return null;

  const yearText = String(year);
  const originalTitle = basic.originalTitle && basic.originalTitle !== '\\N'
    ? basic.originalTitle : basic.primaryTitle;
  const localizedTitle = '';
  const endYear = basic.endYear && basic.endYear !== '\\N' ? Number(basic.endYear) : 0;
  const displayYear = type === 'series' && endYear >= year ? year + '–' + endYear
    : type === 'series' ? yearText + '–' : yearText;
  const genre = genres[0] || 'Sin clasificar';
  return {
    id: 'auto-' + basic.tconst,
    imdbId: basic.tconst,
    title: basic.primaryTitle,
    originalTitle,
    localizedTitle,
    year: displayYear,
    firstYear: year,
    genre,
    genres,
    format: type === 'movie' ? 'Película' : 'Serie',
    rating: score,
    imdbRating: score,
    imdbVotes: Number(votes) || 0,
    google: 'https://www.google.com/search?q=' + encodeURIComponent(basic.primaryTitle + ' ' + yearText),
    imdb: 'https://www.imdb.com/title/' + basic.tconst + '/',
    posterSearch: 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(basic.primaryTitle + ' ' + yearText + ' poster'),
    poster: '',
    note: '',
    type,
    special: false,
    opportunity: false,
    opportunityCandidate: score < threshold,
    released: ''
  };
}

async function loadImdbCatalog() {
  console.log('[IMDb] Iniciando lectura de los datasets oficiales (uso personal/no comercial).');
  const [basicsFile, ratingsFile] = await Promise.all([
    downloadImdbDataset('title.basics.tsv.gz'),
    downloadImdbDataset('title.ratings.tsv.gz')
  ]);
  const basics = new Map();
  let basicCount = 0;
  await forEachGzipLine(basicsFile, line => {
    const cols = line.split('\t');
    const [id, titleType, primaryTitle, originalTitle, isAdult, startYear, endYear, runtimeMinutes, genres] = cols;
    if (!id || isAdult !== '0' || !['movie', 'tvSeries', 'tvMiniSeries'].includes(titleType)) return;
    const year = Number(startYear);
    if (!Number.isInteger(year) || year < 1990 || year > CURRENT_YEAR) return;
    basics.set(id, { tconst: id, titleType, primaryTitle, originalTitle, startYear, endYear, genres });
    basicCount++;
  });
  console.log('[IMDb] Títulos candidatos por tipo y año: ' + basicCount.toLocaleString('es-AR'));

  const main = [];
  const low = new Map();
  let ratingsMatched = 0;
  await forEachGzipLine(ratingsFile, line => {
    const cols = line.split('\t');
    const [id, averageRating, numVotes] = cols;
    const basic = basics.get(id);
    if (!basic) return;
    const item = normalizeImdbDatasetItem(basic, averageRating, numVotes);
    if (!item) return;
    ratingsMatched++;
    if (item.opportunityCandidate) low.set(item.imdbId, item);
    else main.push(item);
  });
  console.log('[IMDb] Con puntuación IMDb dentro de los cortes: ' + main.length.toLocaleString('es-AR') +
    '; candidatos para “Dales una oportunidad”: ' + low.size.toLocaleString('es-AR') +
    '; filas de puntuaciones vinculadas: ' + ratingsMatched.toLocaleString('es-AR'));
  return { main, low: [...low.values()] };
}

async function fetchPage(type, year, skip) {
  const suffix = skip > 0 ? '/skip=' + skip : '';
  const url = SOURCE + '/catalog/' + type + '/year/genre=' + year + suffix + '.json';
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'CineclubCatalogBot/1.0' },
        signal: AbortSignal.timeout(18000)
      });
      if (response.status === 429 || response.status >= 500) {
        throw new Error('Cinemeta HTTP ' + response.status);
      }
      if (!response.ok) throw new Error('Cinemeta HTTP ' + response.status + ' (' + url + ')');
      const json = await response.json();
      return Array.isArray(json.metas) ? json.metas : [];
    } catch (error) {
      lastError = error;
      if (attempt < 3) await delay(700 * (attempt + 1) * (attempt + 1));
    }
  }
  throw lastError || new Error('No se pudo consultar Cinemeta.');
}

async function scanYear(type, year) {
  const collected = [];
  const seen = new Set();
  for (let page = 0; page < MAX_SOURCE_PAGES_PER_YEAR; page++) {
    const skip = page * SOURCE_PAGE_SIZE;
    const metas = await fetchPage(type, year, skip);
    for (const meta of metas) {
      if (!meta || !validImdbId(meta.id) || seen.has(meta.id)) continue;
      seen.add(meta.id);
      collected.push(meta);
    }
    if (metas.length < SOURCE_PAGE_SIZE) return collected;
    await delay(90);
  }
  throw new Error('Se alcanzó el límite de ' + MAX_SOURCE_PAGES_PER_YEAR +
    ' páginas para ' + type + ' ' + year + '. Se cancela la publicación para no guardar un catálogo truncado.');
}

function normalizeMeta(meta, type) {
  const title = String(meta.name || meta.title || '').trim();
  const imdbId = validImdbId(meta.id) ? meta.id : '';
  const rating = Number.parseFloat(meta.imdbRating);
  const releaseInfo = String(meta.releaseInfo || meta.year || meta.released || '');
  const yearMatch = releaseInfo.match(/(19|20)\d{2}/);
  const year = yearMatch ? Number(yearMatch[0]) : 0;
  if (!title || !imdbId || !Number.isFinite(rating) || year < 1990 || year > CURRENT_YEAR) return null;
  const threshold = THRESHOLDS[type];
  const genres = Array.isArray(meta.genres) ? meta.genres.map(String).filter(Boolean) : [];
  const isAnimated = genres.some(genre => /animation|animaci[oó]n/i.test(genre));
  const titleNormalized = norm(title);
  const animationException = [...ANIMATION_EXCEPTIONS].some(name =>
    titleNormalized === norm(name) || titleNormalized.includes(norm(name)));
  if (isAnimated && JAPANESE_ANIME_PATTERN.test(title) && !animationException) return null;
  if (rating < threshold && rating < 5.5) return null;
  const genre = genres[0] || 'Sin clasificar';
  const yearText = String(year);
  return {
    id: 'auto-' + imdbId,
    imdbId,
    title,
    originalTitle: title,
    localizedTitle: '',
    year: yearText,
    firstYear: year,
    genre,
    genres,
    format: type === 'movie' ? 'Película' : 'Serie',
    rating,
    imdbRating: rating,
    google: 'https://www.google.com/search?q=' + encodeURIComponent(title + ' ' + yearText),
    imdb: 'https://www.imdb.com/title/' + imdbId + '/',
    posterSearch: 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(title + ' ' + yearText + ' poster'),
    poster: meta.poster || '',
    note: '',
    type,
    special: false,
    opportunity: false,
    opportunityCandidate: rating < threshold,
    released: meta.released || ''
  };
}

async function readSeedCatalog() {
  const html = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
  const match = html.match(/<script id="catalog-data" type="application\/json">([\s\S]*?)<\/script>/i);
  if (!match) return [];
  const data = JSON.parse(match[1]);
  return [...(data.movies || []), ...(data.series || [])].filter(item => {
    const year = yearOf(item);
    const rating = Number(item.rating);
    const threshold = THRESHOLDS[item.type];
    if (!['movie', 'series'].includes(item.type) || year < 1990 || year > CURRENT_YEAR || !Number.isFinite(rating)) return false;
    if (item.opportunity) return rating >= 5.5 && rating < threshold &&
      Array.isArray(item.positiveReceptionEvidence) && item.positiveReceptionEvidence.length > 0;
    return !item.special && rating >= threshold;
  });
}

function mergeCatalog(discovered, seed) {
  const byId = new Map();
  for (const item of discovered) {
    const id = item.imdbId;
    if (!id) continue;
    const previous = byId.get(id);
    byId.set(id, {
      ...(previous || {}),
      ...item,
      poster: item.poster || previous?.poster || '',
      localizedTitle: item.localizedTitle || previous?.localizedTitle || '',
      note: item.note || previous?.note || '',
      imdbVotes: Number(item.imdbVotes || previous?.imdbVotes || 0)
    });
  }
  const byTitleYearType = new Map([...byId.values()].map(item =>
    [norm(item.title) + '|' + yearOf(item) + '|' + item.type, item.imdbId]));
  for (const item of seed) {
    const id = item.imdbId || (validImdbId(item.id) ? item.id : '') ||
      byTitleYearType.get(norm(item.title) + '|' + yearOf(item) + '|' + item.type) || '';
    if (!id) continue;
    const previous = byId.get(id);
    byId.set(id, {
      ...(previous || {}),
      ...item,
      id: 'auto-' + id,
      imdbId: id,
      title: previous?.title || item.title,
      originalTitle: item.originalTitle || previous?.originalTitle || item.title,
      localizedTitle: item.localizedTitle || previous?.localizedTitle || '',
      rating: Number.isFinite(Number(previous?.rating)) ? Number(previous.rating) : Number(item.rating),
      imdbRating: Number.isFinite(Number(previous?.imdbRating)) ? Number(previous.imdbRating) : Number(item.rating),
      firstYear: yearOf(item) || yearOf(previous),
      type: item.type,
      genre: item.genre || previous?.genre || 'Sin clasificar',
      genres: item.genres || previous?.genres || [item.genre || 'Sin clasificar'],
      opportunity: !!item.opportunity,
      opportunityCandidate: false
    });
  }
  return [...byId.values()].filter(item => {
    const year = yearOf(item);
    const threshold = THRESHOLDS[item.type];
    const rating = Number(item.rating ?? item.imdbRating);
    if (year < 1990 || year > CURRENT_YEAR || !Number.isFinite(rating)) return false;
    if (item.opportunity) return rating >= 5.5 && rating < threshold &&
      Array.isArray(item.positiveReceptionEvidence) && item.positiveReceptionEvidence.length > 0;
    return rating >= threshold;
  });
}

function sortItems(items, sort) {
  const copy = [...items];
  if (sort === 'title') return copy.sort((a, b) => a.title.localeCompare(b.title, 'es'));
  if (sort === 'year') return copy.sort((a, b) => yearOf(b) - yearOf(a) || a.title.localeCompare(b.title, 'es'));
  return copy.sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0) || a.title.localeCompare(b.title, 'es'));
}

function viewItems(all, type, decade, genre) {
  return all.filter(item => {
    if (type === 'opportunity' && !item.opportunity) return false;
    if (type === 'movie' && (item.type !== 'movie' || item.opportunity)) return false;
    if (type === 'series' && (item.type !== 'series' || item.opportunity)) return false;
    if (type === 'all' && item.special) return false;
    if (decade !== 'all' && decadeOf(item) !== decade) return false;
    if (genre !== 'all' && (item.genre || 'Sin clasificar') !== genre) return false;
    return true;
  });
}

async function writeJson(relativePath, value) {
  const target = path.join(OUTPUT, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(value) + '\n');
}

async function main() {
  console.log('Construcción del catálogo completo a partir de IMDb: 1990–' + CURRENT_YEAR);
  const imdbCatalog = await loadImdbCatalog();
  console.log('[IMDb] Candidatos de “Dales una oportunidad”: ' + imdbCatalog.low.length);
  const verifiedOpportunities = await verifyOpportunities(imdbCatalog.low);
  const seed = await readSeedCatalog();
  const all = mergeCatalog([...imdbCatalog.main, ...verifiedOpportunities], seed);
  if (all.length < seed.length || all.length < 300) {
    throw new Error('El catálogo resultante (' + all.length + ') parece incompleto frente a la base inicial (' + seed.length + ').');
  }

  const genres = [...new Set(all.map(item => item.genre || 'Sin clasificar'))].sort((a, b) => a.localeCompare(b, 'es'));
  const decades = [...new Set(all.map(decadeOf).filter(value => value !== 'Sin década'))]
    .sort((a, b) => Number(a.slice(0, 4)) - Number(b.slice(0, 4)));
  const viewTypes = ['all', 'movie', 'series', 'opportunity'];
  const sorts = ['rating', 'title', 'year'];
  const decadeFilters = ['all', ...decades];
  const genreFilters = ['all', ...genres];
  const manifest = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    source: 'IMDb official datasets · puntuaciones y votos; enriquecimiento multimedia complementario de Cinemeta',
    pageSize: PAGE_SIZE,
    minimumYear: 1990,
    maximumYear: CURRENT_YEAR,
    counts: {
      all: all.length,
      movies: all.filter(item => item.type === 'movie' && !item.opportunity).length,
      series: all.filter(item => item.type === 'series' && !item.opportunity).length,
      opportunities: all.filter(item => item.opportunity).length
    },
    genres,
    decades,
    opportunityIds: all.filter(item => item.opportunity).map(item => item.imdbId),
    opportunityTitles: all.filter(item => item.opportunity),
    rouletteItems: [...all].sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0)).slice(0, 300),
    views: {}
  };

  await fs.rm(path.join(OUTPUT, 'views'), { recursive: true, force: true });
  await fs.mkdir(OUTPUT, { recursive: true });
  await writeJson('all.json', all);

  for (const type of viewTypes) {
    for (const decade of decadeFilters) {
      for (const genre of genreFilters) {
        const base = viewItems(all, type, decade, genre);
        if (!base.length && !(type === 'all' && decade === 'all' && genre === 'all')) continue;
        for (const sort of sorts) {
          const ordered = sortItems(base, sort);
          const directory = 'views/' + slug(type) + '/' + slug(decade) + '/' + slug(genre) + '/' + sort;
          const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
          for (let page = 1; page <= totalPages; page++) {
            const relative = directory + '/page-' + page + '.json';
            await writeJson(relative, {
              page,
              pageSize: PAGE_SIZE,
              total: ordered.length,
              items: ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
            });
          }
          const key = [type, decade, genre, sort].join('|');
          manifest.views[key] = { total: ordered.length, pages: totalPages, directory: 'data/catalog/' + directory };
        }
      }
    }
  }

  await writeJson('index.json', manifest);
  const opportunities = manifest.counts.opportunities;
  console.log('Catálogo central creado desde los datasets oficiales de IMDb: ' + all.length + ' títulos (' +
    manifest.counts.movies + ' películas, ' + manifest.counts.series + ' series, ' + opportunities + ' oportunidades).');
  console.log('Vistas paginadas: ' + Object.keys(manifest.views).length + '.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
