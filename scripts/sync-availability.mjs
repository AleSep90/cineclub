import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const COUNTRY = 'AR';
const PAGE_SIZE = 50;
const INPUT = path.join(ROOT, 'index.html');
const OUTPUT_AVAIL = path.join(ROOT, 'data', 'availability', COUNTRY);
const OUTPUT_PLATFORMS = path.join(ROOT, 'data', 'platforms', COUNTRY);
const ENDPOINT = 'https://apis.justwatch.com/graphql';

const PLATFORMS = [
  { id: 'netflix', aliases: ['netflix'] },
  { id: 'prime', aliases: ['amazon prime video', 'prime video', 'amazon video'] },
  { id: 'disney', aliases: ['disney plus', 'disney+'] },
  { id: 'max', aliases: ['max', 'hbo max'] },
  { id: 'apple', aliases: ['apple tv plus', 'apple tv+', 'apple tv'] },
  { id: 'paramount', aliases: ['paramount plus', 'paramount+'] },
  { id: 'mubi', aliases: ['mubi'] },
  { id: 'mercadoplay', aliases: ['mercado play', 'mercado libre play', 'mercadolibre play', 'meli play'] }
];

const QUERY = [
'query GetSearchTitles($searchTitlesFilter: TitleFilter!, $country: Country!, $language: Language!, $first: Int!, $filter: OfferFilter!, $offset: Int = 0) {',
'  popularTitles(country: $country, filter: $searchTitlesFilter, first: $first, sortBy: POPULAR, sortRandomSeed: 0, offset: $offset) {',
'    edges { node { id objectType',
'      content(country: $country, language: $language) { title originalReleaseYear ... on MovieOrShowContent { fullPath externalIds { imdbId tmdbId } } }',
'      offers(country: $country, platform: WEB, filter: $filter) { monetizationType retailPriceValue currency standardWebURL retailPrice(language: $language) package { clearName technicalName shortName slug } }',
'    } }',
'  }',
'}'
].join('\n');

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const clean = (value) => String(value || '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();

function firstYear(item) {
  const value = Number(item.firstYear || (String(item.year || '').match(/(19|20)\d{2}/) || [])[0]);
  return Number.isFinite(value) ? value : 0;
}

function safeId(item) {
  return String(item.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function justWatchUrl(item) {
  const title = item.localizedTitle || item.title || item.originalTitle || '';
  return 'https://www.justwatch.com/ar/buscar?q=' + encodeURIComponent(title);
}

function matches(item, node) {
  const content = node?.content || {};
  const expectedType = item.type === 'movie' ? 'MOVIE' : 'SHOW';
  if (String(node?.objectType || '').toUpperCase() !== expectedType) return false;
  const expectedImdb = item.imdbId || (/^tt\d+$/.test(item.id || '') ? item.id : '');
  const gotImdb = content.externalIds?.imdbId || '';
  if (expectedImdb && gotImdb === expectedImdb) return true;
  const year = firstYear(item);
  const gotYear = Number(content.originalReleaseYear || 0);
  if (year && gotYear && year !== gotYear) return false;
  const names = [item.title, item.originalTitle, item.localizedTitle].filter(Boolean).map(clean);
  return names.includes(clean(content.title || '')) && (!year || !gotYear || year === gotYear);
}

async function search(item) {
  const variants = [...new Set([item.title, item.originalTitle, item.localizedTitle].filter(Boolean))];
  const expectedType = item.type === 'movie' ? 'MOVIE' : 'SHOW';
  const year = firstYear(item);
  for (const title of variants.slice(0, 2)) {
    const variables = {
      searchTitlesFilter: {
        searchQuery: title,
        packages: null,
        includeTitlesWithoutUrl: true,
        objectTypes: [expectedType],
        releaseYear: year ? { min: year, max: year } : {}
      },
      country: COUNTRY,
      language: 'es',
      first: 20,
      offset: 0,
      formatPoster: 'JPG',
      formatOfferIcon: 'PNG',
      profile: 'S718',
      backdropProfile: 'S1920',
      filter: { bestOnly: false }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'origin': 'https://www.justwatch.com',
            'referer': 'https://www.justwatch.com/',
            'user-agent': 'Mozilla/5.0 CineclubAvailabilitySync/1.0'
          },
          body: JSON.stringify({ operationName: 'GetSearchTitles', query: QUERY, variables }),
          signal: AbortSignal.timeout(10000)
        });
        if (response.status === 429 || response.status >= 500) {
          if (attempt < 1) { await delay(1000); continue; }
        }
        if (!response.ok) throw new Error('JustWatch HTTP ' + response.status);
        const payload = await response.json();
        if (payload.errors?.length) throw new Error(payload.errors.map(e => e.message).join('; '));
        const nodes = (payload.data?.popularTitles?.edges || []).map(edge => edge.node).filter(Boolean);
        const best = nodes.find(node => matches(item, node));
        if (best) return { checked: true, node: best };
        break;
      } catch (error) {
        if (/JustWatch HTTP 4(?!29)/.test(error.message || '')) throw error;
        if (attempt >= 1) throw error;
        await delay(900);
      }
    }
    await delay(250);
  }
  return { checked: true, node: null };
}

function offerRows(node) {
  const content = node?.content || {};
  const output = [];
  const seen = new Set();
  for (const offer of (node?.offers || [])) {
    const type = String(offer.monetizationType || '').toUpperCase();
    if (!['FLATRATE', 'SUBSCRIPTION', 'FREE', 'ADS', 'RENT', 'BUY'].includes(type)) continue;
    const pkg = offer.package || {};
    const providerName = pkg.clearName || pkg.shortName || pkg.technicalName || 'Plataforma';
    const key = [clean(providerName), type, offer.standardWebURL || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({
      providerName,
      packageName: pkg.clearName || pkg.technicalName || '',
      monetizationType: type,
      url: offer.standardWebURL || '',
      price: offer.retailPrice || '',
      priceValue: offer.retailPriceValue ?? null,
      currency: offer.currency || null
    });
  }
  return {
    matched: true,
    offers: output,
    matchedTitle: content.title || '',
    matchedYear: content.originalReleaseYear || null,
    justwatchUrl: content.fullPath
      ? 'https://www.justwatch.com' + (String(content.fullPath).startsWith('/') ? content.fullPath : '/' + content.fullPath)
      : '',
    source: 'JustWatch',
    updatedAt: new Date().toISOString()
  };
}

function providerKeys(record) {
  const found = new Set();
  for (const offer of record.offers || []) {
    const type = String(offer.monetizationType || '').toUpperCase();
    if (!['FLATRATE', 'SUBSCRIPTION', 'FREE', 'ADS'].includes(type)) continue;
    const name = clean(offer.providerName + ' ' + offer.packageName);
    for (const platform of PLATFORMS) {
      if (platform.aliases.some(alias => name.includes(clean(alias)))) found.add(platform.id);
    }
  }
  return [...found];
}

async function readExisting(id) {
  try {
    return JSON.parse(await fs.readFile(path.join(OUTPUT_AVAIL, id + '.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const html = await fs.readFile(INPUT, 'utf8');
  const match = html.match(/<script id="catalog-data" type="application\/json">([\s\S]*?)<\/script>/i);
  if (!match) throw new Error('No se encontró catalog-data en index.html.');
  const data = JSON.parse(match[1]);
  const items = [...(data.movies || []), ...(data.series || [])]
    .filter(item => !item.special && firstYear(item) >= 1990 && safeId(item));
  if (!items.length) throw new Error('El catálogo no contiene títulos válidos.');

  await fs.mkdir(OUTPUT_AVAIL, { recursive: true });
  const results = new Map();
  let checked = 0, failed = 0, cursor = 0;
  const workers = Array.from({ length: 5 }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      const id = safeId(item);
      try {
        const result = await search(item);
        const record = result.node
          ? offerRows(result.node)
          : {
              matched: false,
              offers: [],
              justwatchUrl: justWatchUrl(item),
              source: 'JustWatch',
              updatedAt: new Date().toISOString()
            };
        record.itemId = item.id;
        record.imdbId = item.imdbId || null;
        record.title = item.title;
        record.year = item.year || firstYear(item);
        record.type = item.type;
        results.set(id, record);
        checked++;
      } catch (error) {
        failed++;
        const old = await readExisting(id);
        if (old) results.set(id, old);
        console.warn('[availability] ' + item.title + ': ' + error.message);
      }
      if ((checked + failed) % 20 === 0) {
        console.log('Progreso: ' + (checked + failed) + '/' + items.length);
      }
    }
  });
  await Promise.all(workers);

  if (checked < Math.min(25, Math.ceil(items.length * 0.12))) {
    throw new Error('JustWatch solo permitió ' + checked + ' respuestas correctas. No se reemplazan los datos guardados.');
  }

  const providerItems = new Map(PLATFORMS.map(p => [p.id, []]));
  for (const item of items) {
    const id = safeId(item);
    const record = results.get(id) || await readExisting(id);
    if (!record) continue;
    await fs.writeFile(path.join(OUTPUT_AVAIL, id + '.json'), JSON.stringify({
      ...record,
      itemId: item.id,
      imdbId: item.imdbId || null,
      title: item.title,
      year: item.year || firstYear(item),
      type: item.type,
      justwatchUrl: record.justwatchUrl || justWatchUrl(item)
    }, null, 2) + '\n');
    for (const providerId of providerKeys(record)) {
      providerItems.get(providerId).push({
        itemId: item.id,
        imdbId: item.imdbId || null,
        title: item.title,
        originalTitle: item.originalTitle || item.title,
        localizedTitle: item.localizedTitle || '',
        year: item.year || firstYear(item),
        firstYear: firstYear(item),
        genre: item.genre || 'Sin clasificar',
        type: item.type,
        rating: Number(item.rating || 0),
        poster: item.poster || ''
      });
    }
  }

  for (const platform of PLATFORMS) {
    const dir = path.join(OUTPUT_PLATFORMS, platform.id);
    await fs.mkdir(dir, { recursive: true });
    const allTitles = providerItems.get(platform.id)
      .sort((a, b) => (b.rating || 0) - (a.rating || 0) || a.title.localeCompare(b.title, 'es'));
    const variants = [
      { suffix: '', titles: allTitles },
      { suffix: '-movie', titles: allTitles.filter(item => item.type === 'movie') },
      { suffix: '-series', titles: allTitles.filter(item => item.type === 'series') }
    ];
    for (const variant of variants) {
      const titles = variant.titles;
      const pages = Math.max(1, Math.ceil(titles.length / PAGE_SIZE));
      await fs.writeFile(path.join(dir, 'index' + variant.suffix + '.json'), JSON.stringify({
        provider: platform.id,
        country: COUNTRY,
        type: variant.suffix.replace('-', '') || 'all',
        total: titles.length,
        pageSize: PAGE_SIZE,
        pages,
        updatedAt: new Date().toISOString(),
        source: 'JustWatch'
      }, null, 2) + '\n');
      for (let page = 1; page <= pages; page++) {
        const start = (page - 1) * PAGE_SIZE;
        const pageName = 'page' + variant.suffix + '-' + page + '.json';
        await fs.writeFile(path.join(dir, pageName), JSON.stringify({
          page,
          pageSize: PAGE_SIZE,
          total: titles.length,
          items: titles.slice(start, start + PAGE_SIZE)
        }, null, 2) + '\n');
      }
    }
  }

  console.log('Disponibilidad central actualizada.');
  console.log('Títulos procesados: ' + checked + ' correctos; ' + failed + ' fallidos (se conservaron datos anteriores cuando existían).');
  console.log('Plataformas: ' + PLATFORMS.map(p => p.id + '=' + providerItems.get(p.id).length).join(', '));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
