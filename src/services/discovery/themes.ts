import type { SearchResult } from '../tmdb';

const pairs = [
  ['Crime Thrillers', 'Crime', 'Thriller'],
  ['Romantic Comedies', 'Romance', 'Comedy'],
  ['Sci-Fi Adventures', 'Science Fiction', 'Adventure'],
  ['Action Comedies', 'Action', 'Comedy'],
  ['Family Animation', 'Family', 'Animation'],
  ['Mystery Dramas', 'Mystery', 'Drama'],
  ['Sci-Fi Horror', 'Science Fiction', 'Horror'],
  ['Historical Dramas', 'History', 'Drama'],
  ['Action Thrillers', 'Action', 'Thriller'],
  ['Fantasy Adventures', 'Fantasy', 'Adventure'],
  ['Crime Mysteries', 'Crime', 'Mystery'],
  ['Crime Dramas', 'Crime', 'Drama'],
  ['Romantic Dramas', 'Romance', 'Drama'],
  ['Horror Thrillers', 'Horror', 'Thriller'],
  ['Mysteries with a Dark Side', 'Horror', 'Mystery'],
  ['Animated Fantasy', 'Animation', 'Fantasy'],
  ['Animated Comedies', 'Animation', 'Comedy'],
  ['Sci-Fi Action', 'Science Fiction', 'Action'],
  ['Family Adventures', 'Family', 'Adventure'],
  ['Sci-Fi & Fantasy Adventures', 'Sci-Fi & Fantasy', 'Action & Adventure'],
  ['Action & Adventure Dramas', 'Action & Adventure', 'Drama'],
  ['Animated Sci-Fi & Fantasy', 'Animation', 'Sci-Fi & Fantasy'],
  ['War & Politics Dramas', 'War & Politics', 'Drama'],
  ['Animated Adventures', 'Animation', 'Action & Adventure'],
  ['Sci-Fi & Fantasy Dramas', 'Sci-Fi & Fantasy', 'Drama'],
  ['Action & Adventure Comedies', 'Action & Adventure', 'Comedy'],
];

// Only use explicit clues in the synopsis or tags. Titles like "Gravity" are ambiguous.
const stories: [string, string, RegExp][] = [
  ['heist', 'Heists & Con Artists', /\b(heists?|bank robb(?:ers?|ery)|con artists?|con men|con man|swindlers?|safecrackers?)\b/i],
  ['spy', 'Spies & Undercover Missions', /\b(espionage|spies|spy|secret agents?|undercover|double agents?|intelligence (?:officers?|agents?))\b/i],
  ['investigation', 'Detectives on the Case', /\b(detectives?|private investigators?|homicide investigators?|sleuths?)\b/i],
  ['crime', 'Inside Organized Crime', /\b(mafia|mobsters?|gangsters?|crime (?:famil(?:y|ies)|syndicates?|lords?)|kingpins?|drug cartels?|organized crime)\b/i],
  ['revenge', 'Out for Revenge', /\b(revenge|vengeance|avenging|avenges?|vendetta)\b/i],
  ['survival', 'Survival Against the Odds', /\b(stranded|castaways?|fight(?:ing)? for (?:their |his |her )?survival|struggl(?:es?|ing) to survive|sole survivor)\b/i],
  ['space', 'Journeys into Space', /\b(astronauts?|spaceships?|spacecraft|space stations?|interstellar|outer space|distant planets?|galactic empire)\b/i],
  ['time', 'Time Travel & Parallel Worlds', /\b(time (?:loops?|travel\w*|machines?)|parallel (?:worlds?|universes?)|alternate (?:realit(?:y|ies)|timelines?)|multiverse|back in time)\b/i],
  ['haunted', 'Hauntings & Possessions', /\b(haunt(?:ed|ing) (?:house|mansion|apartment)|ghosts?|poltergeists?|exorcis\w+|demonic possession)\b/i],
  ['school', 'High School Days', /\b(high school|boarding school|classmates?|schoolgirls?|schoolboys?)\b/i],
  ['love', 'Falling in Love', /\b(fall(?:s|ing)? in love|love (?:story|affair|triangle)|forbidden love|star.crossed lovers)\b/i],
  ['court', 'In the Courtroom', /\b(courtrooms?|prosecutors?|jurors?|defen[cs]e attorne(?:y|ys)|on trial for|criminal trials?)\b/i],
  ['missing', 'Gone Without a Trace', /\b(missing (?:person|child|daughter|son|girl|boy|woman)|disappears? without a trace|vanish(?:es|ed)? without a trace|mysterious disappearance)\b/i],
  ['escape', 'Prison Breaks & Fugitives', /\b(fugitives?|prison (?:break|escape)|escape[sd]? from (?:a )?prison|escaped convicts?)\b/i],
  ['powers', 'Superheroes & Secret Identities', /\b(superhero(?:es)?|supervillains?|superhuman (?:abilities|powers?|strength)|secret identit(?:y|ies))\b/i],
  ['undead', 'Vampires & the Undead', /\b(vampires?|zombies?|undead|living dead)\b/i],
  ['end', 'After the Apocalypse', /\b(post[- ]?apocalyptic|after the apocalypse|remnants? of humanity|survivors? of (?:a |the )?(?:global |nuclear )?(?:apocalypse|catastrophe))\b/i],
  ['stage', 'Life in the Spotlight', /\b(rock (?:stars?|bands?)|pop stars?|pop idols?|aspiring (?:singers?|musicians?|actors?)|boy bands?|concert tours?)\b/i],
  ['sports', 'The Road to the Championship', /\b(championship (?:games?|match(?:es)?|titles?)|world cup|olympic (?:games|gold|medals?)|boxing champion|playoffs?)\b/i],
  ['war', 'Stories from the Front Lines', /\b(soldiers?|battlefields?|prisoners? of war|world war (?:i{1,2}|[12])|wartime)\b/i],
  ['road', 'Road Trips & Detours', /\b(road trips?|cross[ -]country (?:trips?|drives?|journeys?)|hit(?:s|ting)? the road)\b/i],
  ['small-town', 'Small-Town Stories', /\b(small[ -]towns?|sleepy (?:town|village)|quiet little town|remote village)\b/i],
  ['medical', 'Inside the Hospital', /\b(hospitals?|emergency rooms?|medical residents?|surgical interns?|trauma cent(?:er|re)s?)\b/i],
  ['royal', 'Crowns & Kingdoms', /\b(royal (?:family|court|palace)|crown prince(?:ss)?|heir to the throne|kingdoms?|monarchs?)\b/i],
  ['wedding', 'Wedding Bells', /\b(weddings?|bridesmaids?|bride[ -]to[ -]be|newlyweds?|getting married)\b/i],
  ['magic', 'Witches & Wizards', /\b(witches|witch|witchcraft|wizards?|sorcerers?|sorceress(?:es)?|covens?|warlocks?)\b/i],
  ['alien', 'Alien Encounters', /\b(alien (?:invasion|life|race|species|creatures?|ships?|abduction)|aliens from|extra[ -]?terrestrials?|ufos?)\b/i],
  ['true', 'Inspired by True Events', /\b(based on|inspired by) (?:the |a |an )?(?:incredible |remarkable )?(?:true (?:story|events)|real[ -]life (?:story|events)|actual events)\b/i],
  ['books', 'From Page to Screen', /\b(?:based on|adapted from|adaptation of) [^.]{0,55}\b(?:novels?|books?|manga|comics?|webtoon)\b/i],
  ['treasure', 'Treasure Hunts', /\b(treasure (?:hunts?|hunters?|maps?)|(?:lost|hidden|buried|sunken) treasure|hunt for (?:the )?treasure)\b/i],
];

const languages = new Map(Object.entries({
  ko: 'Korean', ja: 'Japanese', fr: 'French', es: 'Spanish', hi: 'Hindi', it: 'Italian', de: 'German',
  zh: 'Chinese', pt: 'Portuguese', th: 'Thai', tr: 'Turkish', ta: 'Tamil', yue: 'Cantonese',
}));
const labels = new Map(Object.entries({
  Drama: 'Dramas', Comedy: 'Comedies', Action: 'Action', Romance: 'Romance', Thriller: 'Thrillers',
  Western: 'Westerns', History: 'Historical Movies', Music: 'Music Movies', War: 'War Movies', Reality: 'Reality TV',
  'War & Politics': 'War & Politics', Kids: 'Kids’ Shows', Fantasy: 'Fantasy', Family: 'Family Favorites', Documentary: 'Documentaries',
  Mystery: 'Mysteries', Animation: 'Animation', Horror: 'Horror', Crime: 'Crime Stories', Adventure: 'Adventures',
  'Science Fiction': 'Sci-Fi', 'Sci-Fi & Fantasy': 'Sci-Fi & Fantasy', 'Action & Adventure': 'Action & Adventure',
}));

// Generate the same stable keys for the preview and every subsequent See all page.
function themesFor(item: SearchResult, add: (key: string, title: string, family: string, min: number) => void) {
  const plot = [item.overview, ...(item.keywords ?? [])].join(' ');
  for (const [id, title, pattern] of stories) if (pattern.test(plot)) add('story:' + id, title, 'story', 5);
  const language = languages.get(item.language ?? '');
  const decade = item.year && item.year >= 1950 && item.year < 2020 ? Math.floor(item.year / 10) * 10 : null;
  const genres = new Set(item.genres);
  // Broader fallbacks are only used deeper in the feed. Keep the same
  // predicates for See all, including after the year changes.
  if (item.year && item.year >= 1950)
    add('year:' + item.year, (item.kind === 'movie' ? 'Movies' : 'Series') + ' from ' + item.year, 'year', 8);
  for (const genre of genres) {
    const label = labels.get(genre);
    if (!label) continue;
    add('genre:' + genre, label, 'genre', 9);
    if (item.year && item.year >= 2020) {
      const era = Math.floor(item.year / 10) * 10;
      add(era + ':' + genre, label + ' from the ' + era + 's', 'recent', 7);
    }
    if (language) add(item.language + ':' + genre, language + '-Language ' + label, 'language', 5);
    if (item.language && !['en', 'xx', 'und'].includes(item.language))
      add('world:' + genre, 'International ' + label, 'world', 8);
    if (item.voteAverage >= 7.5 && (item.votes ?? 0) >= 500)
      add('rated:' + genre, 'Highly Rated ' + label, 'rated', 8);
    if (decade) add(decade + ':' + genre, label + ' from the ' + decade + 's', 'decade', 6);
  }
  for (const [title, a, b] of pairs) if (genres.has(a) && genres.has(b)) add(a + '+' + b, title, 'pair', 8);
}

export function matchesTheme(item: SearchResult, key: string) {
  let match = false;
  themesFor(item, id => { if ('theme:' + id === key) match = true; });
  return match;
}

export function themePicker(items: SearchResult[], day: number, favorites: Set<string>, previous?: Set<string>) {
  const groups = new Map<string, { key: string; title: string; family: string; min: number; items: SearchResult[] }>();
  for (const item of items) themesFor(item, (id, title, family, min) => {
    const key = 'theme:' + id;
    if (previous?.has(key) || previous?.has(title)) return;
    if (!previous && ['genre', 'year', 'recent'].includes(family)) return;
    if (family === 'genre' && previous?.has(id)) return;
    if (!groups.has(key)) groups.set(key, { key, title, family, min, items: [] });
    groups.get(key)!.items.push(item);
  });
  const options = [...groups.values()].filter(g => g.items.length >= g.min)
    .sort((a, b) => a.key.localeCompare(b.key));

  // Rotate within each priority so a less specific fallback can't stall
  // the daily rotation of stories, languages and eras.
  const tiers = new Map<number, typeof options>();
  for (const group of options) {
    const base = group.family === 'genre' ? -4 : ['year', 'recent'].includes(group.family) ? -2
      : ['world', 'rated'].includes(group.family) ? 0 : group.family === 'pair' ? 2 : 4;
    const priority = base + Number(group.items.some(i => i.genres?.some(g => favorites.has(g))));
    if (!tiers.has(priority)) tiers.set(priority, []);
    tiers.get(priority)!.push(group);
  }
  const choices = [...tiers].sort(([a], [b]) => b - a).flatMap(([priority, tier]) => {
    const offset = day % tier.length;
    return [...tier.slice(offset), ...tier.slice(0, offset)].map(group => ({ ...group, priority }));
  });
  const usedFamilies = new Set<string>();
  return (used: Set<number>) => {
    const available = choices.filter(c => {
      const count = c.items.reduce((n, i) => n + Number(!used.has(i.id)), 0);
      return count >= c.min && count >= c.items.length / 2;
    });
    const specific = available.filter(c => c.priority >= 2);
    const pool = specific.length ? specific : available;
    const choice = pool.find(c => !usedFamilies.has(c.family)) ?? pool[0];
    if (choice) {
      usedFamilies.add(choice.family);
      choices.splice(choices.indexOf(choice), 1);
    }
    return choice;
  };
}
