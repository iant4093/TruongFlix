/**
 * Browse → Music's catalogue, all from Apple's public data: Apple Music's most-played charts (what
 * people are actually streaming), and the iTunes Search API for search, artists' discographies and
 * album tracklists. Each album is one specific release, with exact track titles, numbers, discs and
 * lengths, which is what downloads are matched against and tagged with. Covers and artist photos
 * come straight from Apple's image CDN. Requests go through the app (`music_catalog`), which paces
 * searches and caches answers.
 */

export interface CatalogAlbum {
  chartRank?: number;
  selectedTrackId?: string;
  /** iTunes collection id. */
  id: string;
  title: string;
  artist: string;
  /** iTunes artist id. */
  artistId: string | null;
  /** Cover URL (resized with `sizedCover`). */
  cover: string | null;
  year: number | null;
  /** "Album" | "EP" | "Single" */
  type: string | null;
  /** YYYY-MM-DD, when known. */
  released?: string | null;
  explicit?: boolean;
  /** Genre names, as the store gives them. */
  genres?: string[];
}

export interface CatalogArtist {
  /** iTunes artist id. */
  id: string;
  name: string;
  /** e.g. "Alternative". */
  detail?: string;
}

export interface CatalogSong {
  id: string;
  title: string;
  artist: string;
  lengthMs: number | null;
  album: CatalogAlbum | null;
}

export interface CatalogTrack {
  id?: string;
  title: string;
  artist: string;
  position: number;
  disc: number;
  lengthMs: number | null;
}

/** An album with its tracklist: what's downloaded and how it's tagged. */
export interface CatalogRelease {
  /** `itunes:<collection id>`. */
  id: string;
  title: string;
  artist: string;
  artistId: string | null;
  date: string | null;
  year: number | null;
  type: string | null;
  genres: string[];
  label: string | null;
  tracks: CatalogTrack[];
  cover: string | null;
  explicit: boolean;
}

export interface ArtistPage {
  artist: CatalogArtist & { genre: string | null };
  popular: CatalogAlbum[];
  albums: CatalogAlbum[];
  eps: CatalogAlbum[];
  singles: CatalogAlbum[];
}


type Json = Record<string, unknown>;

export interface ChartSong {
  market?: string;
  id: string;
  rank: number;
  title: string;
  artist: string;
  albumId: string;
  cover: string | null;
}

export interface MusicBatch { albums: CatalogAlbum[]; songs: ChartSong[] }

export function createMusicCatalog(
  fetchCatalog: <T>(url: string, background: boolean) => Promise<T>,
  fetchPhoto: (id: string, country: string) => Promise<string | null>
) {
  const inflight = new Map<string, Promise<unknown>>();
  /**
   * One request per URL at a time: rows that need the same chart share it. `background` requests
   * (an import matching its songs) wait in their own lane, so browsing never waits behind them.
   */
  function catalog<T = Json>(url: string, background = false): Promise<T> {
    let job = inflight.get(url) as Promise<T> | undefined;
    if (!job) {
      job = fetchCatalog<T>(url, background).finally(() => inflight.delete(url));
      inflight.set(url, job);
    }
    return job;
  }

  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const list = (v: unknown) => (Array.isArray(v) ? (v as Json[]) : []);
  const yearOf = (date: unknown) => {
    const y = Number(String(date ?? '').slice(0, 4));
    return y > 1000 ? y : null;
  };

  /** Apple's artwork at `px` pixels square (its image URLs name their size and crop). */
  function sizedCover(url: string | null, px: number): string | null {
    if (!url) return null;
    const sized = /\/\d+x\d+(bb|cw|cc)\.(png|jpe?g|webp)$/;
    return sized.test(url) ? url.replace(sized, (_, crop: string) => `/${px}x${px}${crop === 'cw' ? 'cc' : crop}.jpg`) : url;
  }

  /** The user's country for the store (from the system language, e.g. en-GB → gb), else the US. */
  function chartCountry(locale = typeof navigator === 'undefined' ? 'en-US' : navigator.language): string {
    const region = locale.split(/[-_]/).slice(1).find(part => /^[a-z]{2}$/i.test(part))?.toLowerCase();
    return region && /^[a-z]{2}$/.test(region) ? region : 'us';
  }

  /** "Album - EP" → ["Album", "EP"]; "Album - Single" → ["Album", "Single"]. */
  function splitKind(title: string): [string, string] {
    const m = /^(.*?)\s+-\s+(EP|Single)$/i.exec(title.trim());
    return m ? [m[1], m[2].toUpperCase() === 'EP' ? 'EP' : 'Single'] : [title.trim(), 'Album'];
  }

  /** "KAROL G, Judeline & rusowsky" → each artist on their own. */
  const splitArtists = (credit: string) =>
    credit
      .split(/\s*(?:,|\s&\s|\s(?:feat|ft)\.?\s|\sx\s|\swith\s)\s*/i)
      .map((a) => a.trim())
      .filter(Boolean);

  const norm = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[([](?:explicit|clean)(?: version)?[)\]]/gi, '')
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
      .trim();

  /** Keys an album by its title and artist, the way the library and the catalogue can both name it. */
  const albumKey = (title: string, artist: string) => `${norm(title)}|${norm(artist)}`;

  /**
   * Each album once, in the order first seen: the store lists clean and explicit releases (and
   * chart rows) separately. The explicit release is kept, as that's what people share.
   */
  function uniqueAlbums(albums: CatalogAlbum[]): CatalogAlbum[] {
    const chosen = new Map<string, CatalogAlbum>();
    const order: string[] = [];
    for (const a of albums) {
      const key = albumKey(a.title, a.artist);
      const seen = chosen.get(key);
      if (!seen) order.push(key);
      if (!seen) chosen.set(key, a);
      else if (a.explicit && !seen.explicit) chosen.set(key, seen.chartRank ? { ...a, chartRank: seen.chartRank } : a);
    }
    return order.map((key) => chosen.get(key)!);
  }

  // ---------------------------------------------------------------------------
  // Charts (Apple Music's most played)
  // ---------------------------------------------------------------------------

  const FEEDS = 'https://rss.marketingtools.apple.com/api/v2';

  /** The numeric id at the end of a store link (".../album/name/1097861387?i=1097861390"). */
  const idFromLink = (href: unknown) => /\/(?:id)?(\d+)(?:\?|$)/.exec(String(href ?? ''))?.[1] ?? null;

  // Chart labels are localized per storefront. Keep one vocabulary for the
  // genre filters and taste model even when the next chart calls Rock ロック.
  const chartGenres = new Map(Object.entries({
    5: 'Classical', 6: 'Country', 7: 'Electronic', 8: 'Holiday', 10: 'Singer/Songwriter', 11: 'Jazz', 12: 'Latin',
    14: 'Pop', 15: 'R&B/Soul', 16: 'Soundtrack', 17: 'Dance', 18: 'Hip-Hop/Rap', 20: 'Alternative',
    21: 'Rock', 27: 'J-Pop', 51: 'K-Pop',
  }));
  const genreNames = (r: Json) => list(r.genres).flatMap(g => {
    const id = str(g.genreId);
    const name = chartGenres.get(id ?? '') ?? str(g.name);
    return name && id !== '34' && name !== 'Music' ? [name] : [];
  });

  /** Albums from a most-played albums feed, in chart order. */
  function feedAlbums(feed: unknown): CatalogAlbum[] {
    const rows = list(((feed as Json | null)?.feed as Json | undefined)?.results);
    return uniqueAlbums(
      rows.flatMap((r, index) => {
        const id = str(r.id);
        const name = str(r.name);
        if (!id || !name) return [];
        const [title, type] = splitKind(name);
        const released = str(r.releaseDate)?.slice(0, 10) ?? null;
        return [{
          id,
          chartRank: index + 1,
          title,
          artist: str(r.artistName) ?? 'Unknown artist',
          artistId: str(r.artistId),
          cover: sizedCover(str(r.artworkUrl100), 600),
          year: yearOf(released),
          type,
          released,
          explicit: r.contentAdvisoryRating === 'Explict' || r.contentAdvisoryRating === 'Explicit',
          genres: genreNames(r),
        }];
      }),
    );
  }

  /** The albums behind a most-played songs feed: album id and genres, in chart order. */
  function feedSongAlbums(feed: unknown): { id: string; genres: string[] }[] {
    const rows = list(((feed as Json | null)?.feed as Json | undefined)?.results);
    return rows.flatMap((r) => {
      const id = /\/album\/[^/]*\/(\d+)/.exec(String(r.url ?? ''))?.[1];
      return id ? [{ id, genres: genreNames(r) }] : [];
    });
  }

  const mostPlayed = (country: string, kind: 'albums' | 'songs') => catalog(`${FEEDS}/${country}/music/most-played/100/${kind}.json`);

  async function within<T>(job: Promise<T>, ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([job.catch(() => null), new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms);
      })]);
    } finally { clearTimeout(timer); }
  }

  // Never substitute a multi-country mix for a numbered national chart.
  async function topAlbums(): Promise<CatalogAlbum[]> {
    const albums = feedAlbums(await within(mostPlayed(chartCountry(), 'albums'), 8000));
    if (!albums.length) throw new Error('Apple Music’s album chart couldn’t be reached.');
    return albums;
  }


  async function topSongs(country = chartCountry()): Promise<ChartSong[]> {
    const data = await within(mostPlayed(country, 'songs'), 8000);
    const songs = list((data?.feed as Json | undefined)?.results).flatMap((r, i) => {
      const albumId = idFromLink(r.url);
      const id = str(r.id);
      const title = str(r.name);
      const artist = str(r.artistName);
      if (!id || !albumId || !artist || !title) return [];
      return [{ id, rank: i + 1, title, artist, albumId, cover: sizedCover(str(r.artworkUrl100), 100) }];
    });
    if (!songs.length) throw new Error('Apple Music’s song chart couldn’t be reached.');
    return songs;
  }

  /** Countries whose charts fill the genre rows (big English-language markets, plus the user's). */
  const POOL_COUNTRIES = ['us', 'gb', 'ca', 'au'];

  // Each continuation reads a single public chart or a bounded batch of
  // discographies. The choice of artists comes from public charts only.
  const MARKETS = [...POOL_COUNTRIES, 'de', 'mx', 'jp', 'fr', 'br', 'kr', 'za', 'ie', 'es', 'in', 'it',
    'nz', 'se', 'nl', 'ng', 'ph', 'tw', 'ar', 'pl', 'th', 'co', 'id', 'no', 'cl', 'dk', 'fi', 'pt', 'be'];
  const ARTIST_BATCH = 8;
  const artistIdPattern = /^[1-9]\d{0,15}$/;
  function validMusicSource(source: string) {
    const [kind, param, ...extra] = source.split(':');
    if (!param || extra.length) return false;
    if (kind === 'artists') {
      const ids = param.split(',');
      return ids.length <= ARTIST_BATCH && ids.every(id => artistIdPattern.test(id));
    }
    return (kind === 'albums' || kind === 'songs') && MARKETS.includes(param);
  }

  async function moreMusic(source: string): Promise<MusicBatch> {
    if (!validMusicSource(source)) throw new Error('Unknown music source.');
    const [kind, param] = source.split(':');
    if (kind === 'songs') return { songs: (await topSongs(param)).map(s => ({ ...s, market: param })), albums: [] };
    if (kind === 'albums') {
      const albums = feedAlbums(await within(mostPlayed(param, 'albums'), 8000));
      if (!albums.length) throw new Error('This album chart couldn’t be reached.');
      return { albums, songs: [] };
    }
    const data = await catalog(API + '/lookup?id=' + param + '&entity=album&limit=12&country=' + chartCountry());
    const albums = list(data?.results).flatMap(r => {
      const album = r.wrapperType === 'collection' ? albumFrom(r) : null;
      return album ? [album] : [];
    });
    return { albums: uniqueAlbums(albums), songs: [] };
  }

  function musicSources(page: string, publicPool: CatalogAlbum[], country: string) {
    const chart = page === 'songs' || page === 'albums';
    const markets = MARKETS.filter(cc => cc !== country.toLowerCase() && (chart || !POOL_COUNTRIES.includes(cc)));
    // Start narrower categories where there are likely to be enough matches
    // to fill a screen before sparse-page protection kicks in.
    const preferred = new Map([
      ['kpop', ['kr', 'jp', 'tw', 'th', 'ph']], ['jpop', ['jp', 'tw', 'kr']],
      ['latin', ['mx', 'es', 'co', 'cl', 'ar']], ['country', ['ie', 'nz']],
    ]).get(page) ?? [];
    const position = (cc: string) => preferred.includes(cc) ? preferred.indexOf(cc) : preferred.length;
    markets.sort((a, b) => position(a) - position(b));
    const charts = markets.map(cc => (page === 'songs' ? 'songs:' : 'albums:') + cc);
    if (chart || page === 'artists' || page === 'new') return charts;
    const genre = GENRES.find(g => g.key === page);
    const pool = genre ? publicPool.filter(a => inGenre(a, page)) : publicPool;
    const ids = [...new Set(pool.flatMap(a => a.artistId && artistIdPattern.test(a.artistId) ? [a.artistId] : []))];
    const batches: string[] = [];
    for (let i = 0; i < ids.length; i += ARTIST_BATCH) {
      batches.push('artists:' + ids.slice(i, i + ARTIST_BATCH).join(','));
    }
    if (genre) return [...batches, ...charts];
    return Array.from({ length: Math.max(charts.length, batches.length) }, (_, i) => [batches[i], charts[i]]).flat().filter(Boolean);
  }

  /**
   * Albums people are streaming most, ranked by how high they and their songs chart in the user's
   * country and the big English-language markets; each carries the genres its chart entries name.
   */
  async function chartPool(): Promise<CatalogAlbum[]> {
    const countries = [...new Set([chartCountry(), ...POOL_COUNTRIES])];
    // Every feed at once; one that's slow to answer (Apple's CDN sometimes stalls) is left out.
    const feeds = await Promise.all(
      countries.map(async (cc) => {
        const [albums, songs] = await Promise.all([within(mostPlayed(cc, 'albums'), 4000), within(mostPlayed(cc, 'songs'), 4000)]);
        return { cc, albums: feedAlbums(albums), songs: feedSongAlbums(songs) };
      }),
    );
    if (!feeds.some((f) => f.albums.length || f.songs.length)) throw new Error('Apple Music’s charts couldn’t be reached.');
    const score = new Map<string, number>();
    const genres = new Map<string, Set<string>>();
    const known = new Map<string, CatalogAlbum>();
    for (const feed of feeds) {
      // A single album can have twenty songs on one chart. Count its strongest
      // placement per market, with a modest bonus for appearing on both lists.
      const points = new Map<string, number>();
      const add = (id: string, rank: number, names: string[], scale: number) => {
        const value = (101 - Math.min(rank, 100)) * scale;
        points.set(id, Math.max(points.get(id) ?? 0, value));
        const set = genres.get(id) ?? new Set<string>();
        names.forEach(g => set.add(g));
        genres.set(id, set);
      };
      feed.albums.forEach((a, i) => {
        if (!known.has(a.id)) known.set(a.id, a);
        add(a.id, a.chartRank ?? i + 1, a.genres ?? [], 1);
      });
      feed.songs.forEach((s, i) => add(s.id, i + 1, s.genres, 0.65));
      const both = new Set(feed.songs.map(song => song.id));
      const bonus = new Set(feed.albums.filter(a => both.has(a.id)).map(a => a.id));
      const local = feed.cc === chartCountry();
      for (const [id, value] of points) {
        score.set(id, (score.get(id) ?? 0) + (value + (bonus.has(id) ? 12 : 0)) * (local ? 3 : 1));
      }
    }
    // Albums known only from their songs are looked up together, 50 at a time (the store's limit
    // for one lookup), most played first.
    const missing = [...new Set(feeds.flatMap((f) => f.songs.map((s) => s.id)))]
      .filter((id) => !known.has(id))
      .sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0))
      .slice(0, 200);
    const batches = Array.from({ length: Math.ceil(missing.length / 50) }, (_, i) => missing.slice(i * 50, i * 50 + 50));
    const answers = await Promise.all(batches.map((ids) => within(catalog(`${API}/lookup?id=${ids.join(',')}&country=${chartCountry()}`), 8000)));
    for (const data of answers) {
      for (const r of list((data as Json | null)?.results)) {
        const album = r.wrapperType === 'collection' ? albumFrom(r) : null;
        if (album && !known.has(album.id)) known.set(album.id, { ...album, genres: [str(r.primaryGenreName)].filter((g): g is string => !!g) });
      }
    }
    const ranked = [...known.values()]
      .map((a) => ({ ...a, genres: [...new Set([...(genres.get(a.id) ?? []), ...(a.genres ?? [])])] }))
      .sort((a, b) => (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0));
    if (!ranked.length) throw new Error('Apple Music’s albums couldn’t be loaded.');
    return uniqueAlbums(ranked);
  }

  /** Genres as chips, each matching the store's genre names; only those with enough music show. */
  const GENRES: { key: string; label: string; names: string[] }[] = [
    { key: 'pop', label: 'Pop', names: ['Pop', 'K-Pop', 'Pop Latino'] },
    { key: 'hiphop', label: 'Hip-Hop', names: ['Hip-Hop/Rap', 'Hip-Hop', 'Rap', 'UK Hip-Hop', 'Drill', 'Trap'] },
    { key: 'rnb', label: 'R&B', names: ['R&B/Soul', 'Soul', 'Contemporary R&B'] },
    { key: 'country', label: 'Country', names: ['Country', 'Contemporary Country'] },
    { key: 'alternative', label: 'Alternative', names: ['Alternative', 'Indie Rock', 'Indie Pop'] },
    { key: 'rock', label: 'Rock', names: ['Rock', 'Hard Rock', 'Metal', 'Punk', 'Classic Rock'] },
    { key: 'latin', label: 'Latin', names: ['Latin', 'Urbano latino', 'Música Mexicana', 'Regional Mexicano', 'Pop Latino', 'Reggaeton'] },
    { key: 'dance', label: 'Dance & Electronic', names: ['Dance', 'Electronic', 'House', 'Techno', 'Electronica'] },
    { key: 'kpop', label: 'K-Pop', names: ['K-Pop'] },
    { key: 'jpop', label: 'J-Pop', names: ['J-Pop'] },
    { key: 'jazz', label: 'Jazz', names: ['Jazz', 'Contemporary Jazz', 'Smooth Jazz'] },
    { key: 'classical', label: 'Classical', names: ['Classical', 'Classical Crossover'] },
    { key: 'singer', label: 'Singer/Songwriter', names: ['Singer/Songwriter', 'Folk'] },
    { key: 'soundtrack', label: 'Soundtracks', names: ['Soundtrack', 'Original Score'] },
    { key: 'holiday', label: 'Holiday', names: ['Holiday', 'Christmas', 'Christmas: Pop'] },
  ];

  const inGenre = (album: CatalogAlbum, key: string) => {
    const genre = GENRES.find((g) => g.key === key);
    return !!genre && (album.genres ?? []).some((g) => genre.names.includes(g));
  };

  /** The genres with enough charting albums to fill a row. */
  const genresIn = (pool: CatalogAlbum[], min = 6) => GENRES.filter((g) => pool.filter((a) => inGenre(a, g.key)).length >= min);

  /** Albums and EPs out in the last six weeks, most played first. */
  function recentFrom(pool: CatalogAlbum[], today = new Date()): CatalogAlbum[] {
    const end = today.toISOString().slice(0, 10);
    const cutoff = new Date(today.getTime() - 42 * 86400_000).toISOString().slice(0, 10);
    return pool.filter((a) => a.released && a.released >= cutoff && a.released <= end && a.type !== 'Single' && !/^various artists$/i.test(a.artist));
  }

  /** The artists behind the most played albums, in order. */
  function artistsFrom(albums: CatalogAlbum[]): CatalogArtist[] {
    const seen = new Set<string>();
    return albums.flatMap((a) => {
      const name = a.artist.split(/\s+(?:&|feat\.?|ft\.?|x|with)\s+|,\s*/i)[0].trim();
      const key = name.toLowerCase();
      if (!a.artistId || !name || seen.has(key) || seen.has(a.artistId) || /^(various artists|cast of|original .*cast)/i.test(name)) return [];
      seen.add(key);
      seen.add(a.artistId);
      return [{ id: a.artistId, name }];
    });
  }

  // ---------------------------------------------------------------------------
  // Search, albums and artists (iTunes Search API)
  // ---------------------------------------------------------------------------

  const API = 'https://itunes.apple.com';

  /** An album from a search or lookup result. */
  function albumFrom(r: Json): CatalogAlbum | null {
    const id = str(r.collectionId);
    const name = str(r.collectionName);
    if (!id || !name) return null;
    const [title, kind] = splitKind(name);
    const tracks = num(r.trackCount);
    // The store marks EPs and singles in the title; very short releases without one are singles.
    const type = kind !== 'Album' ? kind : tracks != null && tracks <= 2 ? 'Single' : 'Album';
    const released = str(r.releaseDate)?.slice(0, 10) ?? null;
    return {
      id,
      title,
      artist: str(r.artistName) ?? 'Unknown artist',
      artistId: str(r.artistId),
      cover: sizedCover(str(r.artworkUrl100), 600),
      year: yearOf(released),
      type,
      released,
      explicit: r.collectionExplicitness === 'explicit',
      genres: str(r.primaryGenreName) ? [String(r.primaryGenreName)] : [],
    };
  }

  async function searchMusic(query: string, expanded = false) {
    const term = encodeURIComponent(query.trim());
    const country = chartCountry();
    const [albumData, songData] = await Promise.all([
      catalog(`${API}/search?term=${term}&media=music&entity=album&limit=${expanded ? 200 : 50}&country=${country}`),
      catalog(`${API}/search?term=${term}&media=music&entity=song&limit=${expanded ? 200 : 40}&country=${country}`),
    ]);
    const albumRows = list((albumData as Json | null)?.results);
    const songRows = list((songData as Json | null)?.results).filter((r) => r.wrapperType === 'track' && r.kind === 'song');
    const albums = uniqueAlbums(albumRows.map(albumFrom).filter((a): a is CatalogAlbum => !!a));
    const seen = new Set<string>();
    const songs: CatalogSong[] = songRows.flatMap((r) => {
      const id = str(r.trackId);
      const title = str(r.trackName);
      const artist = str(r.artistName) ?? 'Unknown artist';
      const key = `${title?.toLowerCase()}|${artist.toLowerCase()}`;
      if (!id || !title || seen.has(key)) return [];
      seen.add(key);
      return [{ id, title, artist, lengthMs: num(r.trackTimeMillis), album: albumFrom(r) }];
    });
    // Artists whose name matches what was typed, as they appear in the results.
    const words = norm(query).split(' ').filter(Boolean);
    const artists = new Map<string, CatalogArtist>();
    for (const r of [...albumRows, ...songRows]) {
      const id = str(r.artistId);
      const name = str(r.artistName);
      if (!id || !name || artists.has(id) || /^various artists$/i.test(name)) continue;
      const nameWords = norm(name).split(' ');
      if (words.length && words.every((w) => nameWords.some((n) => n.startsWith(w)))) artists.set(id, { id, name, detail: str(r.primaryGenreName) ?? undefined });
    }
    return { albums, artists: [...artists.values()].slice(0, expanded ? 30 : 10), songs,
      hasMore: !expanded && (albumRows.length >= 50 || songRows.length >= 40) };
  }

  /** "℗ 1997 XL Recordings Ltd" → "XL Recordings Ltd". */
  function labelFrom(copyright: unknown): string | null {
    const text = str(copyright);
    if (!text) return null;
    const cleaned = text
      .replace(/^(?:[℗©]|\([cCpP]\))\s*/, '')
      .replace(/^\d{4}(?:\s*[-,]\s*\d{4})*\s*/, '')
      .trim();
    return cleaned || null;
  }

  /** An album and its tracklist from an iTunes lookup. */
  function releaseFrom(lookup: unknown): CatalogRelease {
    const rows = list((lookup as Json | null)?.results);
    const collection = rows.find((r) => r.wrapperType === 'collection');
    const album = collection && albumFrom(collection);
    if (!collection || !album) throw new Error('This album isn’t in the store any more.');
    const tracks: CatalogTrack[] = rows
      .filter((r) => r.wrapperType === 'track' && (r.kind === 'song' || r.kind == null))
      .map((r) => ({
        id: str(r.trackId) ?? undefined,
        title: str(r.trackName) ?? 'Untitled',
        artist: str(r.artistName) ?? album.artist,
        position: num(r.trackNumber) ?? 0,
        disc: num(r.discNumber) ?? 1,
        lengthMs: num(r.trackTimeMillis),
      }))
      .filter((t) => t.position > 0)
      .sort((a, b) => a.disc - b.disc || a.position - b.position);
    return {
      id: `itunes:${album.id}`,
      title: album.title,
      artist: album.artist,
      artistId: album.artistId,
      date: album.released ?? null,
      year: album.year,
      type: album.type,
      genres: [str(collection.primaryGenreName)].filter((g): g is string => !!g && g !== 'Music'),
      label: labelFrom(collection.copyright),
      tracks,
      cover: album.cover,
      explicit: !!album.explicit,
    };
  }

  async function albumDetail(id: string): Promise<CatalogRelease> {
    const release = releaseFrom(await catalog(`${API}/lookup?id=${encodeURIComponent(id)}&entity=song&limit=200&country=${chartCountry()}`));
    if (!release.tracks.length) throw new Error('The store doesn’t list this album’s songs, so it can’t be downloaded.');
    return release;
  }

  async function artistDetail(who: CatalogArtist): Promise<ArtistPage> {
    const data = await catalog(`${API}/lookup?id=${encodeURIComponent(who.id)}&entity=album&limit=200&country=${chartCountry()}`);
    const rows = list((data as Json | null)?.results);
    const info = rows.find((r) => r.wrapperType === 'artist');
    // The store lists an artist's albums most popular first.
    const all = uniqueAlbums(rows.filter((r) => r.wrapperType === 'collection').map(albumFrom).filter((a): a is CatalogAlbum => !!a));
    const byDate = (items: CatalogAlbum[]) => [...items].sort((a, b) => (b.released ?? '').localeCompare(a.released ?? ''));
    return {
      artist: { id: who.id, name: str(info?.artistName) ?? who.name, genre: str(info?.primaryGenreName) },
      popular: all.filter((a) => a.type !== 'Single').slice(0, 12),
      albums: byDate(all.filter((a) => a.type === 'Album')),
      eps: byDate(all.filter((a) => a.type === 'EP')),
      singles: byDate(all.filter((a) => a.type === 'Single')),
    };
  }

  const photos = new Map<string, Promise<string | null>>();
  /** An artist's photo from their Apple Music page (null when they have none, or for now). */
  function artistPhoto(id: string): Promise<string | null> {
    let job = photos.get(id);
    if (!job) {
      job = fetchPhoto(id, chartCountry()).catch(() => {
        // Not remembered: the next time this artist shows, it's asked for again.
        photos.delete(id);
        return null;
      });
      photos.set(id, job);
    }
    return job;
  }

  /** Only requested after the listener explicitly chooses an artist. */
  async function albumsByName(artist: string) {
    const data = await catalog(`${API}/search?term=${encodeURIComponent(artist)}&media=music&entity=album&attribute=artistTerm&limit=200&country=${chartCountry()}`);
    return uniqueAlbums(list(data?.results).flatMap(r => {
      const album = albumFrom(r);
      return album && norm(album.artist) === norm(artist) ? [album] : [];
    }));
  }

  return {
    catalog,
    sizedCover,
    chartCountry,
    splitArtists,
    albumKey,
    uniqueAlbums,
    idFromLink,
    feedAlbums,
    feedSongAlbums,
    topAlbums,
    topSongs,
    validMusicSource,
    moreMusic,
    musicSources,
    chartPool,
    GENRES,
    inGenre,
    genresIn,
    recentFrom,
    artistsFrom,
    albumFrom,
    searchMusic,
    labelFrom,
    releaseFrom,
    albumDetail,
    artistDetail,
    artistPhoto,
    albumsByName,
  };
}
