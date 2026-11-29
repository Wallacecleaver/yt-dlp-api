const { load } = require('cheerio');

const ALLOCINE = 'https://www.allocine.fr';
const DAILYMOTION = 'https://www.dailymotion.com';
const DAILYMOTION_ID = /^x[a-z0-9]{5,15}$/;
const TRAILER_ID = /^(?:dm-x[a-z0-9]{5,15}|ac-\d{1,12}-\d{1,12})$/;
const PAGE_TIMEOUT = 3500;
const PAGE_LIMIT = 2 * 1024 * 1024;

function allocineVideoLink(url) {
  if (url.origin !== ALLOCINE || url.username || url.password) return null;
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return null; }
  const legacy = /^\/video\/player_gen_cmedia=(\d{1,12})([^/]*)\.html$/.exec(path);
  const video = legacy?.[1] ?? /^\/video\/video-(\d{1,12})\/?$/.exec(path)?.[1];
  const params = new URLSearchParams(legacy?.[2]?.replace(/^&/, ''));
  const filmIds = [...params.getAll('cfilm'), ...url.searchParams.getAll('cfilm')];
  if (!video || filmIds.length !== 1 || !/^\d{1,12}$/.test(filmIds[0]) || params.has('cserie') || url.searchParams.has('cserie')) return null;
  return { film: filmIds[0], video };
}

function trailerId(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (TRAILER_ID.test(input)) return input;
  if (DAILYMOTION_ID.test(input)) return `dm-${input}`;
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const daily = url.origin === DAILYMOTION || url.origin === 'https://dailymotion.com'
      ? /^\/video\/(x[a-z0-9]+)\/?$/.exec(url.pathname)?.[1]
      : url.origin === 'https://dai.ly' ? /^\/(x[a-z0-9]+)\/?$/.exec(url.pathname)?.[1] : null;
    if (DAILYMOTION_ID.test(daily || '')) return `dm-${daily}`;
    const allocine = allocineVideoLink(url);
    return allocine ? `ac-${allocine.film}-${allocine.video}` : null;
  } catch { return null; }
}

function parseTrailerId(id) {
  if (!TRAILER_ID.test(id)) return null;
  const [source, primary, video] = id.split('-');
  if (source === 'dm') return { dailymotion: primary };
  return { film: primary, video, url: `${ALLOCINE}/video/player_gen_cmedia=${video}&cfilm=${primary}.html` };
}

async function getPage(url, request, timeout = PAGE_TIMEOUT) {
  const res = await request(url, { redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { Accept: 'text/html' } });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`AlloCiné HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PAGE_LIMIT) throw new Error('Page AlloCiné trop volumineuse');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return load(Buffer.concat(chunks).toString('utf8'));
}

function links($, selector) {
  const result = new Map();
  $(selector).each((_, element) => {
    const node = $(element);
    const code = /(?:^|\s)ACr([A-Za-z0-9+/=]{3})ACr([A-Za-z0-9+/=]+)(?=\s|$)/.exec(node.attr('class') || '');
    const href = node.attr('href') || (code ? Buffer.from(code[1] + code[2], 'base64').toString('utf8') : '');
    if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) return;
    const text = [node.text(), node.attr('title'), node.attr('aria-label')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const priority = node.hasClass('meta-title-link') ? 1 : 0;
    const prior = result.get(href);
    if (!prior || priority > prior.priority || (priority === prior.priority && text.length > prior.text.length)) {
      result.set(href, { text, node, priority });
    }
  });
  return result;
}

function normalize(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/œ/g, 'oe').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

async function matchingFilm($, titles, years, request) {
  const matches = new Set();
  const uncertain = new Set();
  for (const [href, { node }] of links($, 'main .meta-title-link, a[href*="fichefilm"]')) {
    const match = /^\/film\/fichefilm(?:_gen_cfilm=|-)(\d{1,12})(?:\.html|\/)?(?:[?#]|$)/.exec(href);
    if (!match) continue;
    const name = node.text().trim() || node.attr('title') || node.find('img').first().attr('alt') || '';
    const suffix = /\s*\(((?:19|20)\d{2})\)\s*$/.exec(name);
    const card = node.closest('.entity-card, li');
    const date = card.find('.meta-body-info .date, .date').first().text();
    const release = /\b(?:19|20)\d{2}\b/.exec(date)?.[0] || suffix?.[1];
    if (!titles.has(normalize(suffix ? name.slice(0, suffix.index) : name))) continue;
    if (years.has(release)) matches.add(match[1]);
    else if (!release) uncertain.add(match[1]);
  }
  if (matches.size) return matches.size === 1 ? matches.values().next().value : null;

  // Un homonyme peut n’apparaître que dans les résultats de la catégorie Vidéos.
  for (const [href, { text }] of links($, 'main .meta-title-link')) {
    const label = normalize(text);
    if (![...titles].some((title) => label.startsWith(`${title} `) &&
      /^(?:bande annonce|extrait|bonus|teaser)\b/.test(label.slice(title.length + 1)))) continue;
    const video = allocineVideoLink(new URL(href, ALLOCINE));
    if (video) uncertain.add(video.film);
  }
  if (uncertain.size > 4) return null;
  const verified = await Promise.all([...uncertain].map(async (id) => {
    try {
      const film = await getPage(`${ALLOCINE}/film/fichefilm_gen_cfilm=${id}.html`, request);
      const label = normalize(film('.titlebar-title').first().text());
      const production = film('.item').filter((_, element) => /année de production/i.test(film(element).text())).first().text();
      const year = /\b(?:19|20)\d{2}\b/.exec(production)?.[0];
      return titles.has(label) && years.has(year) ? id : null;
    } catch { return null; }
  }));
  const ids = verified.filter(Boolean);
  return ids.length === 1 ? ids[0] : null;
}

function trailerLanguage(label) {
  const title = normalize(label);
  if (!/\bbande annonce\b/.test(title) || /\b(?:extrait|making of|interview|teaser)\b/.test(title)) return null;
  if (/\b(?:vostfr|vost fr|vo stfr|vo st fr|sous titre[es]* en francais)\b/.test(title)) return 'vostfr';
  if (/\b(?:vf|vff|version francaise)\b/.test(title)) return 'vf';
  if (/\b(?:vo|version originale)\b/.test(title) && !/\b(?:vost|sous titre)\b/.test(title)) return 'vo';
  return null;
}

async function findAllocineTrailers({ title, originalTitle, year, frenchYear }, request = fetch) {
  const queries = [...new Set([title, originalTitle].filter(Boolean))];
  const titles = new Set(queries.map(normalize).filter(Boolean));
  const years = new Set([year, frenchYear].filter(Boolean));
  let film;
  for (const query of queries) {
    const search = new URL('/rechercher/', ALLOCINE);
    search.searchParams.set('q', query);
    const page = await getPage(search, request);
    film = await matchingFilm(page, titles, years, request);
    if (film) break;
  }
  if (!film) return [];
  const page = await getPage(`${ALLOCINE}/videos/fichefilm-${film}/toutes/`, request);
  const variants = new Map();
  for (const [href, { text }] of links(page, 'a[href], [class*="ACr"]')) {
    const language = trailerLanguage(text);
    if (!language || variants.has(language)) continue;
    const source = allocineVideoLink(new URL(href, ALLOCINE));
    if (source?.film === film) variants.set(language, { language, id: `ac-${film}-${source.video}` });
  }
  return ['vf', 'vostfr', 'vo'].filter((language) => variants.has(language)).map((language) => variants.get(language));
}

function validMp4(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        url.hostname.endsWith('.vid.web.acsta.net') && /\.mp4$/i.test(url.pathname)) return url.href;
  } catch { /* Métadonnées incomplètes. */ }
  return null;
}

async function resolveAllocine(source, timeout, request = fetch) {
  const $ = await getPage(source.url, request, timeout);
  let dailymotion;
  let mp4;
  let playerMp4;
  let conflicting = false;
  $('[data-model]').each((_, element) => {
    try {
      const model = JSON.parse($(element).attr('data-model'));
      if (!Array.isArray(model?.videos)) return;
      for (const video of model.videos) {
        if (String(video?.id) !== source.video) continue;
        if ((video.relatedEntityId != null && String(video.relatedEntityId) !== source.film) ||
            (video.relatedEntityType && video.relatedEntityType !== 'movie')) {
          conflicting = true;
          continue;
        }
        if (DAILYMOTION_ID.test(video.idDailymotion || '')) dailymotion ??= video.idDailymotion;
        const sources = video.sources ?? (model.videos.length === 1 ? model.sources : null);
        if (sources && typeof sources === 'object') {
          for (const media of Object.values(sources)) {
            playerMp4 ??= validMp4(typeof media === 'string' ? media : media?.src || media?.url) ?? undefined;
          }
        }
      }
    } catch { /* Autre modèle de page. */ }
  });
  if (conflicting) return {};
  $('script[type="application/ld+json"]').each((_, element) => {
    try {
      const doc = JSON.parse($(element).text());
      const objects = Array.isArray(doc) ? doc : doc?.['@graph'] || [doc];
      for (const object of objects) {
        if (object?.['@type'] !== 'VideoObject') continue;
        const linked = typeof object.url === 'string' ? allocineVideoLink(new URL(object.url, ALLOCINE)) : null;
        if (linked && (linked.video !== source.video || linked.film !== source.film)) continue;
        if (object.embedUrl === `https://player.allocine.fr/${source.video}.html` || linked) {
          mp4 ??= validMp4(object.contentUrl) ?? undefined;
        }
      }
    } catch { /* Métadonnées incomplètes. */ }
  });
  return { dailymotion, mp4: mp4 || playerMp4 };
}

module.exports = { TRAILER_ID, trailerId, parseTrailerId, findAllocineTrailers, resolveAllocine };
