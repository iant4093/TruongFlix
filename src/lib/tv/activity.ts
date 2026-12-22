import type { historyPage, YearSummary } from '../activity';
import {
  action,
  folder,
  id,
  line,
  link,
  prompt,
  refresh,
  text,
  type Page,
  type Reply,
  type Row,
  type TvApi,
} from './menu.ts';

const time = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
};
const detail = (label: string, info: string): Row => ({ label, info });
const ranked = (title: string, items: { title: string; seconds: number }[]) =>
  detail(line(title, items[0].title), items.map((v, i) => line(i + 1 + '. ' + v.title, time(v.seconds))).join('\n'));
export async function activityMenu(api: TvApi, input: Page): Promise<Reply> {
  if (input.view === 'activity.hide') {
    await api.post('/activity/hide', { id: id(api, input.id), type: input.type, day: input.day });
    return refresh('Hidden from history', true);
  }
  if (input.view === 'activity.history') {
    const q = text(input.text, 200);
    const offset = Math.max(0, Number(input.offset) | 0);
    const result = await api.get<ReturnType<typeof historyPage>>('/activity', { q, offset });
    const rows: Row[] = [prompt('Search history', 'activity.history')];
    if (q) rows.push(link('Show all', 'activity.history'));
    if (offset) rows.push(link('Previous page', 'activity.history', { text: q, offset: offset - 100 }));
    for (const r of result.rows) {
      const label =
        line(r.series_title, r.season_number != null ? 'S' + r.season_number + ' E' + r.episode_number : '', r.title) ||
        'Removed title';
      const choices: Row[] = [];
      if (r.available && r.key) {
        choices.push({ label: 'Play from beginning', play: { label, type: r.media_type, id: r.media_id, resume: 0 } });
        choices.push({ label: 'More info', local: r.key });
      }
      choices.push({
        ...action('Hide from history', 'activity.hide', { id: r.media_id, type: r.media_type, day: r.day }),
        confirm:
          'Remove this day’s viewing of ' + label + ' from History and Wrapped? Your progress will stay the same.',
      });
      rows.push({ ...folder(label, choices), note: line(r.day, time(r.seconds)) });
    }
    if (offset + 100 < result.count)
      rows.push(link('Next page', 'activity.history', { text: q, offset: offset + 100 }));
    return {
      title: line('History', result.count + ' entries', time(result.total)),
      rows,
      hint: q || 'Select a title to play it or hide it from history.',
    };
  }
  if (input.view !== 'activity.wrapped') return api.fail('Unknown activity view');
  const report = await api.get<YearSummary>('/wrapped', { year: input.year });
  const { stats: s, musicStats: m, gameStats: g } = report;
  const rows: Row[] = [];
  if (report.years.length > 1)
    rows.push(
      folder(
        'Choose a year',
        report.years.map((year) => link(String(year), 'activity.wrapped', { year }))
      )
    );
  rows.push(
    detail(
      line('Viewing time', time(s.seconds), s.days + ' days'),
      [
        s.movies + ' movies',
        s.shows + ' shows',
        s.episodes + ' episodes',
        s.busiestDay && line('Busiest day', s.busiestDay.day, time(s.busiestDay.seconds)),
        s.longestStreak &&
          line('Longest streak', s.longestStreak.days + ' days', s.longestStreak.from, 'to ' + s.longestStreak.to),
        s.binge && line('Biggest marathon', s.binge.title, s.binge.episodes + ' episodes', s.binge.day),
      ]
        .filter(Boolean)
        .join('\n')
    )
  );
  if (s.topMovies.length) rows.push(ranked('Top movies', s.topMovies));
  if (s.topShows.length) rows.push(ranked('Top shows', s.topShows));
  if (s.topGenres.length)
    rows.push(
      ranked(
        'Top genres',
        s.topGenres.map((v) => ({ ...v, title: v.name }))
      )
    );
  if (s.seconds)
    rows.push(
      detail(
        'Viewing by month',
        s.months
          .map((v, i) =>
            line(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][i], time(v))
          )
          .join('\n')
      )
    );
  if (m) {
    const songs = [
      detail(
        line(m.plays + ' plays', time(m.seconds)),
        [m.songs + ' songs', m.artists + ' artists', m.albums + ' albums', m.days + ' days'].join('\n')
      ),
    ];
    if (m.topSongs.length)
      songs.push(
        ranked(
          'Top songs',
          m.topSongs.map((v) => ({ ...v, title: line(v.title, v.artist) }))
        )
      );
    if (m.topArtists.length)
      songs.push(
        ranked(
          'Top artists',
          m.topArtists.map((v) => ({ ...v, title: v.name }))
        )
      );
    if (m.topAlbums.length) songs.push(ranked('Top albums', m.topAlbums));
    if (m.topGenres.length)
      songs.push(
        ranked(
          'Top genres',
          m.topGenres.map((v) => ({ ...v, title: v.name }))
        )
      );
    if (m.onRepeat)
      songs.push(
        detail('On repeat', line(m.onRepeat.title, m.onRepeat.artist, m.onRepeat.plays + ' plays', m.onRepeat.day))
      );
    rows.push(folder(line('Music', time(m.seconds)), songs));
  }
  if (g && g.topGames.length)
    rows.push(
      folder(line('Games', time(g.seconds)), [
        ranked('Top games', g.topGames),
        detail(
          line(g.sessions + ' sessions', g.days + ' days'),
          line(g.games + ' games', g.longestSession?.title, g.longestSession && time(g.longestSession.seconds))
        ),
      ])
    );
  return { title: 'Wrapped    ·    ' + report.year, rows };
}
