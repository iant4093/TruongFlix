// This same client runs over HTTP against a standalone server and inside the
// desktop smoke test on each OS. Both start with one PIN-protected owner and
// the same movie. Obtain every media identifier from the public API.
export async function checkSharedHost(request, stream) {
  function check(condition, message) {
    if (!condition) throw Error(message);
  }
  const profile = 1;
  const unlock = async manage => {
    const { key } = await request('/unlock', { profile, pin: '7204', manage });
    check(key, 'Missing owner authorization');
    return { profile, key };
  };
  const access = await unlock(false);
  const owner = await unlock(true);
  const post = (path, body = {}, status = 200) => request(path, { ...body, ...access }, status);
  const get = (path, query = {}) => request(path + '?' + new URLSearchParams({ ...query, ...access }));
  const configure = (data = {}, status = 200) => request('/admin/settings', { ...data, ...owner }, status);
  await post('/admin/settings', {}, 403);
  const { settings, locked } = await configure();
  check(!locked.includes('askAfter'), 'Unexpected host override');
  const update = { ...settings, askAfter: settings.askAfter === 4 ? 3 : 4, skipIntro: true };
  await configure({ expected: settings, settings: { ...update, port: 12345 } }, 400);
  await configure({ expected: settings, settings: update });
  await configure({ expected: settings, settings }, 409);
  const saved = (await configure()).settings;
  check(saved.askAfter === update.askAfter && saved.skipIntro, 'Owner preferences were not stored');

  const library = await get('/library');
  const item = library.all.find(entry => entry.title === 'Waves');
  const tv = await get('/library', { tv: 1 });
  check(item && tv.menus && tv.all.some(entry => entry.key === item.key), 'TV and web libraries differ');
  const menu = await post('/tv', { intent: { view: 'library.shelves' } });
  check(menu.rows?.length > 0, 'Missing TV library actions');
  const { play } = await get('/title', { item: item.key });
  const target = { type: 'movie', id: play.id, start: 0, sid: 0, native: true, formats: ['mp4:h264:aac'] };
  const open = args => post('/play', { ...target, ...args });
  const original = await open({});
  check(original.mode === 'direct' && original.native && original.askAfter === update.askAfter && original.skipIntro,
    'Native playback ignored server policy');
  if (stream) {
    // Ask both engines for a full native timeline and decode the *same* manifest
    // shape used by the proxy. A quality change may start in the middle of a file.
    const candidate = await open({
      native: false, pairedToken: original.token, desktopVod: true, forceConversion: true,
      noBFrames: true, start: 9, quality: { res: '480', level: 'low' },
    });
    check(candidate.mode === 'hls' && !candidate.growing && !candidate.offset && !candidate.remux &&
      candidate.url === '/stream/' + candidate.token + '/index.m3u8' && candidate.start === 9,
      'A quality change did not return a seekable native stream');
    const playlist = await stream(candidate.url);
    const names = playlist.trim().split(/\r?\n/).filter(line => line && !line.startsWith('#'));
    check(playlist.includes('#EXT-X-PLAYLIST-TYPE:VOD') && playlist.includes('#EXT-X-ENDLIST') &&
      names.length > 2 && names.every(name => /^(?:seg\d+|\d{6})\.ts$/.test(name)), 'Incomplete native timeline');
    // A seek and an immediate rewind must both return MPEG-TS, with the
    // original direct grant still playable if the viewer cancels the change.
    for (const name of [names[2], names[0]]) {
      const bytes = await stream(candidate.url.replace('index.m3u8', name));
      check(bytes.length >= 188 && bytes.first === 0x47, 'Unreadable video after seeking');
    }
    await request('/stop', { token: candidate.token });
    const source = await stream(original.url);
    check(source.length > 1024, 'Cancelling a quality change ended the original stream');
  }
  const cast = await open({ pairedToken: original.token, casting: true });
  check(cast.token && cast.token !== original.token, 'Receiver did not receive an independent grant');
  await post('/play', { ...target, pairedToken: cast.token }, 403);
  const active = await post('/admin/status');
  check(active.streams.length === 2 && active.streams.every(s => s.kind === 'play' && s.id && s.title === 'Waves'),
    'Incomplete stream status');
  for (const secret of [original.token, cast.token, owner.key, access.key])
    check(!JSON.stringify(active).includes(secret), 'Private authorization in public stream status');
  await post('/admin/stop', { id: original.token }, 404);
  await request('/stop', { token: original.token });
  check(!(await post('/admin/status')).streams.length, 'Stopping playback left an orphaned receiver');
  await post('/play', { ...target, pairedToken: original.token }, 403);
  const again = await open({});
  const [playing] = (await post('/admin/status')).streams;
  await post('/admin/stop', { id: playing.id });
  await post('/admin/stop', { id: playing.id }, 404);
  await post('/play', { ...target, pairedToken: again.token }, 403);
  await configure({ expected: saved, settings });
}
