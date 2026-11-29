const assert = require('node:assert/strict');
const { test } = require('node:test');
const { trailerId, parseTrailerId, findAllocineTrailers, resolveAllocine } = require('../trailerSources');

const filmPath = (id) => `/film/fichefilm_gen_cfilm=${id}.html`;
const videoPath = (film, id) => `/video/player_gen_cmedia=${id}&cfilm=${film}.html`;
const acl = (href) => {
  const encoded = Buffer.from(href).toString('base64');
  return `ACr${encoded.slice(0, 3)}ACr${encoded.slice(3)}`;
};
const card = (id, year = '') => `<div class="entity-card"><span class="meta-title-link ${acl(filmPath(id))}">L’Odyssée</span><div class="meta-body-info"><span class="date">${year}</span></div></div>`;
const clip = (film, id, label) => `<a class="meta-title-link" href="${videoPath(film, id).replace('&', '&amp;')}">${label}</a>`;
const request = (pages) => async (url) => {
  const body = pages[new URL(url).pathname];
  return new Response(body, { status: body ? 200 : 404 });
};

test('selected sources are restricted to canonical provider URLs and identifiers', () => {
  assert.equal(trailerId('https://dai.ly/xah8kqy'), 'dm-xah8kqy');
  assert.equal(trailerId(`https://www.allocine.fr${videoPath(8, 19)}`), 'ac-8-19');
  assert.equal(trailerId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(trailerId('https://www.dailymotion.com.example/video/xah8kqy'), null);
  assert.equal(trailerId('https://www.allocine.fr/video/player_gen_cmedia=10&cfilm=8&cfilm=9.html'), null);
});

test('identifies the correct film, its variants, and ignores recommended trailers', async () => {
  const pages = {
    '/rechercher/': `<main>${card(1, '2016')}${card(2, '2026')}</main>`,
    '/videos/fichefilm-2/toutes/': [clip(1, 10, 'L’Odyssée Bande-annonce VF'),
      clip(2, 21, 'L’Odyssée Bande-annonce VO STFR'), clip(2, 20, 'L’Odyssée Bande-annonce VF'),
      clip(2, 22, 'L’Odyssée Extrait VF'), `<a href="${videoPath(2, 20)}">Bandes-annonces Bandes-annonces</a>`].join(''),
  };
  assert.deepEqual(await findAllocineTrailers({ title: "L'Odyssée", year: '2026' }, request(pages)), [
    { id: 'ac-2-20', language: 'vf' }, { id: 'ac-2-21', language: 'vostfr' },
  ]);
  assert.deepEqual(await findAllocineTrailers({ title: "L'Odyssée", year: '2025' }, request(pages)), []);
});

test('checks the production year when the search page has no release date', async () => {
  const pages = {
    '/rechercher/': `<main>${card(1, '2016')}${card(2)}</main>`,
    [filmPath(2)]: '<h1 class="titlebar-title">L’Odyssée</h1><div class="item">Année de production 2026</div>',
    '/videos/fichefilm-2/toutes/': clip(2, 20, 'L’Odyssée Bande-annonce VF'),
  };
  assert.deepEqual(await findAllocineTrailers({ title: "L'Odyssée", year: '2026' }, request(pages)), [
    { id: 'ac-2-20', language: 'vf' },
  ]);
});

test('only reads sources belonging to the requested video', async () => {
  const mp4 = 'https://fr.vid.web.acsta.net/files/20.mp4';
  const schema = { '@type': 'VideoObject', embedUrl: 'https://player.allocine.fr/20.html', contentUrl: mp4 };
  const page = (film) => `<figure data-model='${JSON.stringify({ videos: [
    { id: 10, idDailymotion: 'x123456' }, { id: 20, relatedEntityId: film, idDailymotion: 'xah8kqy' },
  ] })}'></figure><script type="application/ld+json">${JSON.stringify(schema)}</script>`;
  const source = parseTrailerId('ac-2-20');
  const pathname = new URL(source.url).pathname;
  assert.deepEqual(await resolveAllocine(source, 1000, request({ [pathname]: page(2) })), { mp4, dailymotion: 'xah8kqy' });
  assert.deepEqual(await resolveAllocine(source, 1000, request({ [pathname]: page(1) })), {});
});
