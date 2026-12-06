const dayMs = 86_400_000;
const koreaOffsetMs = 9 * 60 * 60 * 1000;
const gameNames = new Map([
  ['cs-go', 'CS2'], ['counter-strike', 'CS2'], ['counter-strike-2', 'CS2'], ['cs2', 'CS2'],
  ['lol', '리그 오브 레전드'], ['league-of-legends', '리그 오브 레전드'],
  ['valorant', '발로란트'], ['pubg', '배틀그라운드'],
  ['overwatch', '오버워치'], ['overwatch-2', '오버워치'], ['ow', '오버워치'],
  ['eternal-return', '이터널 리턴'],
  ['dota-2', '도타 2'], ['dota2', '도타 2'], ['rocket-league', '로켓 리그'], ['rl', '로켓 리그'],
]);

function koreaDayStart(time) {
  return Math.floor((time + koreaOffsetMs) / dayMs) * dayMs - koreaOffsetMs;
}

function httpsUrl(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.protocol === 'https:' && !/(^|\.)chzzk\.naver\.com\.?$/i.test(url.hostname) && !url.username && !url.password && !url.port ? url.href : null;
}

function playableEmbed(value) {
  const url = httpsUrl(value);
  return url && /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\//.test(url) ? url : null;
}

const pubgLive = 'https://www.youtube.com/channel/UCAl4HWznMn7KhKBRFO5eiFA/live';
const pgcUrl = 'https://pubgesports.com/ko/news/11316';

// Match days and Korean start times from the organizer's PGC 2026 announcement.
function pgcSchedule(time) {
  const date = new Date(koreaDayStart(time) + koreaOffsetMs).toISOString().slice(0, 10);
  const day = Number(date.slice(-2));
  if (!date.startsWith('2026-12-') || ![1, 2, 3, 4, 5, 6, 11, 12, 13].includes(day)) return [];
  const stage = day === 1 ? '퀄리파잉 스테이지' : day === 6 ? '서바이벌 파이널'
    : day < 6 ? `서바이벌 스테이지 ${day - 1}일차` : `그랜드 파이널 ${day - 10}일차`;
  const confirmedVideo = {
    '2026-12-01': 'mFDtbSfoQxY',
    '2026-12-06': 'TWQi7UZy8wo',
  }[date];
  const start = Date.parse(date + (day === 13 ? 'T18:00' : 'T20:00') + ':00+09:00');
  return [{
    slug: 'pgc-2026-' + date, game: '배틀그라운드', title: 'PGC 2026 ' + stage,
    starts_at: new Date(start).toISOString(), league: 'PUBG Global Championship 2026',
    kind: 'match', broadcast_group: 'pgc-2026', event_url: pgcUrl, watch_url: pubgLive,
    streams: confirmedVideo ? ['https://www.youtube.com/watch?v=' + confirmedVideo, pubgLive] : [pubgLive],
    broadcast_available: time >= start - 5 * 60_000,
  }];
}

const redBullGroup = 'red-bull-league-of-its-own-2026';
const redBullChannel = 'https://www.youtube.com/channel/UC8VddvuHJzIj__Ud0rY2_ww/live';
const redBullStart = Date.parse('2026-12-05T14:00:00Z');
const redBullEnd = Date.parse('2026-12-06T04:00:00+09:00');

function redBullSchedule(time) {
  if (time < koreaDayStart(redBullStart) || time >= redBullEnd) return [];
  return [{
    slug: redBullGroup + '-broadcast', game: '리그 오브 레전드', title: 'Red Bull League of Its Own 2026',
    starts_at: new Date(redBullStart).toISOString(), kind: 'match', broadcast_group: redBullGroup,
    event_url: 'https://www.redbull.com/gb-en/events/red-bull-league-of-its-own',
    watch_url: redBullChannel, broadcast_available: time >= redBullStart - 5 * 60_000,
  }];
}

const pglChannels = [
  'https://www.youtube.com/@PGL/streams',
  'https://www.twitch.tv/pgl',
  'https://www.twitch.tv/pgl_cs2',
  'https://kick.com/pgl',
  'https://kick.com/pglcs2',
];

export function addEsportsBroadcastFallback(event) {
  if (event.slug === redBullGroup || (event.game === '리그 오브 레전드' &&
      Math.abs(Date.parse(event.starts_at) - redBullStart) < dayMs &&
      /league of (?:its|their) own/i.test([event.title, event.league, event.series].join(' ')))) {
    return { ...event, broadcast_group: redBullGroup,
      streams: [...new Set([...(event.streams ?? []), event.watch_url, redBullChannel].filter(Boolean))] };
  }
  if (event.slug === 'pgc-2026') {
    return { ...event, broadcast_group: event.slug,
      watch_url: !event.watch_url || event.watch_url === pgcUrl ? pubgLive : event.watch_url };
  }
  const date = Date.parse(event.starts_at);
  const eventNames = [event.league, event.series, event.tournament, event.title].filter(Boolean).join(' ');
  if (event.game !== 'CS2' || date < Date.parse('2026-11-24T00:00:00+09:00') ||
      date >= Date.parse('2026-12-14T00:00:00+09:00') || !Number.isFinite(date) ||
      (event.slug !== 'pgl-singapore-2026' && !/(?:major[^a-z0-9]+singapore|singapore[^a-z0-9]+major)/i.test(eventNames) &&
        !(event.league === 'PGL' && /\bsingapore\s+2026\b/i.test(event.series ?? '')))) return event;

  // PGL published individual feeds for these opening matches. The other matches keep the official channel links.
  let youtube;
  if (date >= Date.parse('2026-11-28T12:30:00+09:00') && date < Date.parse('2026-11-28T14:00:00+09:00')) {
    const title = event.title ?? '';
    if (/\bfut\b/i.test(title) && /\bfly\s*quest\b/i.test(title)) youtube = 'https://www.youtube.com/watch?v=FcPVVC-NUPw';
    if (/\bmongolz\b/i.test(title) && /\blynn\s*vision\b/i.test(title)) youtube = 'https://www.youtube.com/watch?v=1OoZJoHCCyk';
  }
  const streams = [...new Set([...(event.streams ?? []), event.watch_url, youtube, ...pglChannels].filter(Boolean))];
  return { ...event, broadcast_group: 'pgl-singapore-2026', streams, watch_url: event.watch_url ?? streams[0] };
}

export function createTodayMatches(token, fetchMatches = fetch, now = Date.now, fetchChannel = fetch) {
  const schedule = { day: null, until: 0, promise: null };
  const live = { day: null, until: 0, promise: null };
  let rateLimitedUntil = 0;

  let koreanFeed;
  async function resolveKoreanFeed(session) {
    if (!session.broadcast_available || session.streams[0] !== pubgLive) return;
    if (koreanFeed?.slug !== session.slug || now() >= koreanFeed.until) {
      const previous = koreanFeed?.slug === session.slug ? koreanFeed.url : null;
      const entry = { slug: session.slug, until: now() + 60_000, url: previous };
      koreanFeed = entry;
      entry.request = (async () => {
        try {
          const response = await fetchChannel(pubgLive, { signal: AbortSignal.timeout(8000) });
          if (!response.ok) return;
          const page = await response.text();
          const json = page.match(/ytInitialPlayerResponse\s*=\s*(\{[^]*?\});\s*<\/script>/)?.[1];
          const video = json && JSON.parse(json).videoDetails;
          if (video?.isLive && video.channelId === 'UCAl4HWznMn7KhKBRFO5eiFA' &&
              /\bPGC\s*2026\b/i.test(video.title) && /^[\w-]{11}$/.test(video.videoId)) {
            entry.url = 'https://www.youtube.com/watch?v=' + video.videoId;
            entry.until = now() + 5 * 60_000;
          }
        } catch { /* Keep the same day's last confirmed stream and channel link. */ }
      })();
    }
    const entry = koreanFeed;
    await entry.request;
    if (entry.url) session.streams.unshift(entry.url);
  }

  async function collect(start, running) {
    const end = start + dayMs;
    const matches = [];
    for (let page = 1; page <= 10; page++) {
      if (now() < rateLimitedUntil) throw new Error('PandaScore is rate limited');
      const url = new URL(running ? 'https://api.pandascore.co/matches/running' : 'https://api.pandascore.co/matches');
      url.search = new URLSearchParams({
        ...(running ? {} : { 'range[scheduled_at]': [start, end - 1].map(time => new Date(time).toISOString()).join(',') }),
        'page[number]': String(page),
        'page[size]': '100',
        sort: 'scheduled_at,id',
      });
      const response = await fetchMatches(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now();
        rateLimitedUntil = Math.max(rateLimitedUntil, now() + (delay > 0 ? delay : 60_000));
      }
      if (!response.ok) throw new Error(`PandaScore HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Invalid PandaScore match list');

      // A successful response can supply live status even when the running endpoint is delayed.
      for (const match of rows) {
        const game = gameNames.get(match.videogame?.slug) ?? (match.videogame?.id === 3 ? 'CS2' : match.videogame?.name);
        const startsAt = Date.parse(match.scheduled_at ?? match.begin_at);
        if (!game || !Number.isInteger(match.id) || !match.name || !Number.isFinite(startsAt) ||
            (!running && (startsAt < start || startsAt >= end)) || ['canceled', 'postponed'].includes(match.status)) continue;
        const streams = Array.isArray(match.streams_list) ? match.streams_list : [];
        const channels = streams.filter(Boolean)
          .sort((a, b) => Number(!!b.official) - Number(!!a.official) || Number(b.language === 'ko') - Number(a.language === 'ko'));
        const urls = [...new Set([
          ...channels.flatMap(entry => [httpsUrl(entry.raw_url), playableEmbed(entry.embed_url)]),
          httpsUrl(match.official_stream_url),
        ].filter(Boolean))];
        matches.push({
          slug: `pandascore-${match.id}`,
          game,
          title: match.name,
          starts_at: new Date(startsAt).toISOString(),
          league: match.league?.name ?? null,
          series: match.serie?.full_name ?? null,
          tournament: match.tournament?.name ?? null,
          event_url: httpsUrl(match.league?.url),
          watch_url: urls[0] ?? null,
          streams: urls,
          kind: 'match',
          status: running ? 'running' : match.status,
          live: running,
        });
      }
      if (rows.length < 100) return matches;
    }
    throw new Error('PandaScore match list exceeded ten pages');
  }

  function cached(cache, day, interval, running) {
    if (cache.day === day && cache.promise) return cache.promise;
    if (cache.day === day && now() < cache.until) return Promise.resolve(cache.data);
    cache.day = day;
    const request = collect(day, running).then(data => {
      if (cache.promise === request) {
        cache.until = now() + interval;
        cache.data = { data, ok: true };
      }
      return { data, ok: true };
    }).catch(error => {
      console.warn('Esports lookup unavailable:', error.message);
      const result = { data: [], ok: false };
      if (cache.promise === request) {
        cache.until = Math.max(now() + 30_000, rateLimitedUntil);
        cache.data = result;
      }
      return result;
    }).finally(() => {
      if (cache.promise === request) cache.promise = null;
    });
    cache.promise = request;
    return request;
  }

  async function getSnapshot() {
    const official = [...pgcSchedule(now()), ...redBullSchedule(now())];
    const pgc = official.find(session => session.broadcast_group === 'pgc-2026');
    if (pgc) {
      await resolveKoreanFeed(pgc);
      pgc.watch_url = pgc.streams[0];
    }
    if (!token) return { matches: official, scheduleAvailable: false, liveAvailable: false };
    const day = koreaDayStart(now());
    const [scheduled, running] = await Promise.all([
      cached(schedule, day, dayMs, false),
      cached(live, day, 30_000, true),
    ]);
    const matches = new Map(scheduled.data.map(match => [match.slug, {
      ...match,
      live: match.status === 'running' && !running.ok,
    }]));
    for (const match of running.data) {
      const previous = matches.get(match.slug);
      const streams = [...new Set([...match.streams, ...(previous?.streams ?? [])])];
      matches.set(match.slug, { ...match, streams, watch_url: streams[0] ?? null });
    }
    for (const session of official) {
      if (session.broadcast_group === redBullGroup) {
        const detailed = [...matches.values()].some(match => addEsportsBroadcastFallback(match).broadcast_group === redBullGroup);
        if (!detailed) matches.set(session.slug, session);
        continue;
      }
      const existing = [...matches.values()].find(match => match.game === session.game &&
        match.starts_at === session.starts_at &&
        /PUBG Global Championship|\bPGC\b/i.test([match.title, match.league, match.series].join(' ')));
      if (existing) {
        existing.streams = [...new Set([...session.streams, ...existing.streams])];
        existing.watch_url = session.watch_url;
        existing.broadcast_group = session.broadcast_group;
        existing.broadcast_available = existing.status !== 'finished' && session.broadcast_available;
      } else matches.set(session.slug, session);
    }
    return {
      matches: [...matches.values()].sort((a, b) => a.starts_at.localeCompare(b.starts_at)),
      scheduleAvailable: scheduled.ok,
      liveAvailable: running.ok,
    };
  }

  function startDailySchedule() {
    if (!token) return;
    async function refresh() {
      const day = koreaDayStart(now());
      const result = await cached(schedule, day, dayMs, false);
      const midnight = day + dayMs;
      const next = result.ok ? midnight : Math.min(midnight, Math.max(now() + 60_000, schedule.until));
      setTimeout(refresh, Math.max(1, next - now())).unref();
    }
    void refresh();
  }

  return { getSnapshot, startDailySchedule };
}
