import { safeSlug, ratingUrl } from '../src/lib/ratingLinks.ts';

// Mirror the desktop resolver. Use critic percentages, never audience scores
// or a title with a similar name. Resolve only provider-owned identifiers.
function fromClaims(claims, movie) {
  const result = {};
  const current = (key) =>
    (claims[key] ?? [])
      .filter((v) => v.rank !== 'deprecated')
      .sort((a, b) => Number(b.rank === 'preferred') - Number(a.rank === 'preferred'));
  const value = (v) => v.mainsnak?.datavalue?.value;
  const slug = (key, prefix) =>
    current(key)
      .map(value)
      .filter((v) => typeof v === 'string' && v.startsWith(prefix))
      .map((v) => safeSlug(v.slice(prefix.length)))
      .find(Boolean);
  for (const row of current('P444')) {
    const source = row.qualifiers?.P447?.[0]?.datavalue?.value?.id;
    const score = value(row);
    if (source === 'Q105584' && /^(100|\d{1,2})\s*%$/.test(score)) result.rt ??= parseInt(score, 10);
    if (source === 'Q150248' && /^(100|\d{1,2})\s*\/100$/.test(score)) result.metacritic ??= parseInt(score, 10);
  }
  result.rtSlug = slug('P1258', movie ? 'm/' : 'tv/');
  result.metacriticSlug = slug('P1712', movie ? 'movie/' : 'tv/');
  if (movie) result.letterboxdSlug = slug('P6127', '');
  return result;
}

function aggregate(html, kind, site, id) {
  const film = site === 'letterboxd';
  if (film && !html.includes('themoviedb.org/movie/' + id + '"') && !html.includes('themoviedb.org/movie/' + id + '/'))
    return;
  const max = film ? 5 : 100;
  for (const script of html.split('application/ld+json').slice(1)) {
    const block = script.split('</script>', 1)[0];
    let data;
    try {
      data = JSON.parse(block.slice(block.indexOf('{'), block.lastIndexOf('}') + 1));
    } catch {
      continue;
    }
    const r = data?.aggregateRating;
    if (
      data?.['@type'] !== (kind === 'movie' ? 'Movie' : 'TVSeries') ||
      Number(r?.bestRating) !== max ||
      r.ratingValue == null
    )
      continue;
    if (!film && r.name !== 'Metascore' && !String(r.description).includes('Tomatometer')) continue;
    const n = Number(r.ratingValue);
    if (n >= 0 && n <= max) return film ? n : Math.round(n);
  }
}

export function createScores({ store, metadata, options, signal }) {
  const pending = new Map();
  const { tmdb, enabled } = metadata;
  const { omdbKey, fetcher = fetch } = options;
  async function read(url) {
    const response = await fetcher(url, {
      headers: { 'User-Agent': 'TruongFlix/3 (https://github.com/iant4093/TruongFlix)' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
    });
    if (!response.ok) return '';
    let length = 0;
    const bytes = [];
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 3000000) return '';
      bytes.push(chunk);
    }
    return Buffer.concat(bytes).toString('utf8');
  }
  async function publicScores(kind, id) {
    if (!enabled) return {};
    const entity = await tmdb.getWikidataId(kind, id);
    if (!/^Q\d{1,13}$/.test(entity)) return {};
    const data = JSON.parse(await read('https://www.wikidata.org/wiki/Special:EntityData/' + entity + '.json'));
    const scores = fromClaims(data.entities[entity].claims, kind === 'movie');
    await Promise.all(
      ['rt', 'metacritic', 'letterboxd'].map(async (site) => {
        if (scores[site] != null || !scores[site + 'Slug']) return;
        const html = await read(ratingUrl(site, { kind, title: '' }, scores)).catch(() => '');
        scores[site] = aggregate(html, kind, site, id);
      })
    );
    return scores;
  }
  async function imdb(kind, id, item) {
    const imdbId = item?.imdbId || (enabled ? await tmdb.getImdbId(kind, id) : null);
    if (!/^tt\d+$/.test(imdbId)) return {};
    const out = { imdbId };
    if (!omdbKey) return out;
    const url = 'https://www.omdbapi.com/?' + new URLSearchParams({ i: imdbId, apikey: omdbKey });
    const data = await read(url)
      .then(JSON.parse)
      .catch(() => null);
    if (data?.Response === 'True') {
      const score = Number(data.imdbRating);
      if (score > 0 && score <= 10) out.imdb = score;
      const tomato = data.Ratings?.find((s) => s.Source === 'Rotten Tomatoes')?.Value;
      if (/^(100|\d{1,2})%$/.test(tomato)) out.rt = parseInt(tomato, 10);
      if (/^(100|\d{1,2})$/.test(data.Metascore)) out.metacritic = Number(data.Metascore);
    }
    return out;
  }
  return async (kind, id, item) => {
    const key = kind + ':' + id + ':' + (item?.imdbId || '') + ':' + !!omdbKey;
    const local = {
      imdbId: item?.imdbId,
      imdb: item?.imdbRating ?? null,
      rt: item?.rtScore ?? null,
      metacritic: item?.metacritic ?? null,
    };
    if (!enabled && !omdbKey) return local;
    const cached = store.read('scores', 0, key);
    if (cached?.until > Date.now()) return { ...local, ...cached.scores };
    if (!pending.has(key)) {
      if (pending.size >= 6) return local;
      const task = Promise.all([publicScores(kind, id).catch(() => ({})), imdb(kind, id, item).catch(() => ({}))])
        .then(([pub, other]) => {
          const scores = { ...pub, ...other };
          const until = Date.now() + (Object.values(scores).some((s) => typeof s === 'number') ? 86400000 : 3600000);
          if (!signal.aborted) store.put('scores', 0, key, { until, scores }, 3000);
          return scores;
        })
        .finally(() => pending.delete(key));
      pending.set(key, task);
    }
    return { ...local, ...(await pending.get(key)) };
  };
}
