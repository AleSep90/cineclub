import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const SOURCE = 'https://v3-cinemeta.strem.io';
const OUTPUT = path.join(ROOT, 'data', 'catalog');
const PAGE_SIZE = 50;
const SOURCE_PAGE_SIZE = 100;
const MAX_SOURCE_PAGES_PER_YEAR = 30;
const CONCURRENCY = 4;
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
  for (const item of discovered) byId.set(item.imdbId, item);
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
  console.log('Descubrimiento histórico completo: 1990–' + CURRENT_YEAR);
  const jobs = [];
  for (const type of TYPES) {
    for (let year = 1990; year <= CURRENT_YEAR; year++) jobs.push({ type, year });
  }
  const scanned = [];
  let cursor = 0;
  let failed = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      try {
        const metas = await scanYear(job.type, job.year);
        for (const meta of metas) {
          const item = normalizeMeta(meta, job.type);
          if (item && !item.opportunityCandidate) scanned.push(item);
        }
        console.log('[Cinemeta] ' + job.type + ' ' + job.year + ': ' + metas.length + ' registros');
      } catch (error) {
        failed++;
        console.error('[Cinemeta] ERROR ' + job.type + ' ' + job.year + ': ' + error.message);
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw new Error('Fallaron ' + failed + ' consultas anuales. No se publica una base incompleta.');

  const seed = await readSeedCatalog();
  const all = mergeCatalog(scanned, seed);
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
    source: 'Cinemeta · puntuaciones IMDb',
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
          const files = [];
          const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
          for (let page = 1; page <= totalPages; page++) {
            const relative = 'views/' + slug(type) + '/' + slug(decade) + '/' + slug(genre) + '/' + sort + '/page-' + page + '.json';
            files.push('data/catalog/' + relative);
            await writeJson(relative, {
              page,
              pageSize: PAGE_SIZE,
              total: ordered.length,
              items: ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
            });
          }
          const key = [type, decade, genre, sort].join('|');
          manifest.views[key] = { total: ordered.length, pages: totalPages, files };
        }
      }
    }
  }

  await writeJson('index.json', manifest);
  const opportunities = manifest.counts.opportunities;
  console.log('Catálogo central creado: ' + all.length + ' títulos (' +
    manifest.counts.movies + ' películas, ' + manifest.counts.series + ' series, ' + opportunities + ' oportunidades).');
  console.log('Vistas paginadas: ' + Object.keys(manifest.views).length + '.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
