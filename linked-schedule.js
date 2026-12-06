import { channelVideos, matchingBroadcast } from './channel-matches.js';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { load } from 'cheerio';

export function scheduleUrl(value) {
  const url = typeof value === 'string' && value.length <= 2000 && URL.parse(value);
  return url && url.protocol === 'https:' && !url.port && !url.username && !url.password ? url.href : null;
}

async function download(input, redirects = 0) {
  const url = new URL(scheduleUrl(input));
  const { address } = await lookup(url.hostname, { family: 4 });
  if (ipaddr.parse(address).range() !== 'unicast') throw Error('Public address required');
  const result = await new Promise((resolve, reject) => {
    const req = https.get(url, {
      agent: false, family: 4, autoSelectFamily: false, lookup: (_host, _options, done) => done(null, address, 4),
      signal: AbortSignal.timeout(5000),
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 2_000_000) req.destroy(Error('Schedule too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
  });
  if ([301,302,303,307,308].includes(result.status) && result.location && redirects < 2) {
    return download(new URL(result.location, url).href, redirects + 1);
  }
  if (result.status !== 200) throw Error('Schedule unavailable');
  return result.body;
}

function broadcastLinks(values) {
  const links = new Set();
  for (const text of values.flat(Infinity)) {
    if (typeof text !== 'string') continue;
    for (const [candidate] of text.matchAll(/https:\/\/[^\s<>"\\]+/gi)) {
      const url = URL.parse(candidate.replace(/[.,;)]+$/, ''));
      if (!url || url.username || url.password || url.port) continue;
      const host = url.hostname.replace(/^(www\.|m\.)/, '');
      if (host === 'twitch.tv' && /^\/(?:[a-z0-9_]{1,25}|videos\/\d+)\/?$/i.test(url.pathname)) {
        links.add('https://www.twitch.tv' + url.pathname);
      } else if (host === 'youtu.be' || host === 'youtube.com' || host === 'youtube-nocookie.com') {
        const id = host === 'youtu.be' ? url.pathname.slice(1) :
          url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.match(/^\/(?:embed|live|shorts)\/([\w-]+)\/?$/)?.[1];
        if (/^[\w-]{11}$/.test(id ?? '')) links.add('https://www.youtube.com/watch?v=' + id);
        else if (host === 'youtube.com' && /^\/channel\/UC[\w-]{22}(?:\/live)?\/?$/.test(url.pathname)) links.add(url.href);
      }
    }
  }
  return [...links];
}

export function parseSchedule(body, url) {
  const rows = new Map();
  function add(title, date, links = []) {
    if (typeof title !== 'string' || !title.trim() || typeof date !== 'string') return;
    const time = Date.parse(date);
    if (!Number.isFinite(time)) return;
    const key = title.trim() + time;
    const streams = [...new Set([...(rows.get(key)?.streams ?? []), ...broadcastLinks(links)])];
    rows.set(key, { title: title.trim(), starts_at: new Date(time).toISOString(), streams });
  }
  if (body.includes('BEGIN:VCALENDAR')) {
    for (const [,event] of body.replace(/\r?\n[ \t]/g, '').matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/g)) {
      const start = event.match(/^DTSTART(?:;TZID=([^:\r\n]+))?:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)\s*$/m);
      const title = event.match(/^SUMMARY:(.+)$/m)?.[1];
      if (!start) continue;
      const [,zone,y,m,d,h,min,sec,z] = start;
      if (zone && !['Asia/Seoul','UTC','Asia/Tokyo'].includes(zone)) continue;
      add(title, y+'-'+m+'-'+d+'T'+h+':'+min+':'+sec+(z || (zone === 'UTC' ? 'Z' : '+09:00')), [event]);
    }
  } else {
    const $ = load(body);
    if (url && /^(www\.)?callofdutyleague\.com$/.test(new URL(url).hostname)) {
      const data = JSON.parse($('#__NEXT_DATA__').text() || '{}');
      function collect(node) {
        if (!node || typeof node !== 'object') return;
        const teams = node.competitors;
        if (Array.isArray(teams) && teams.length === 2 && Number.isFinite(node.date?.startTime)) {
          add(teams.map(team => team.longName || team.shortName || 'TBD').join(' vs '),
            new Date(node.date.startTime * 1000).toISOString(), [node.watchUrl, node.streamUrl]);
        }
        Object.values(node).forEach(collect);
      }
      collect(data.props?.pageProps?.blocks);
    }
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if ([node['@type']].flat().some(type => typeof type === 'string' && /Event$/.test(type))) {
        const date = node.startDate;
        const media = [node.video, node.location, node.subjectOf, node.potentialAction].flat().filter(Boolean);
        const links = [node.url, node.description, ...media.flatMap(item => typeof item === 'string' ? [item] :
          [item.url, item.embedUrl, item.contentUrl, item.target?.urlTemplate, item.target])];
        if (typeof date === 'string' && date.includes('T')) add(node.name, /(?:Z|[+-]\d\d:?\d\d)$/i.test(date) ? date : date+'+09:00', links);
      }
      Object.values(node).forEach(visit);
    }
    $('script[type="application/ld+json"]').each((_, script) => {
      try { visit(JSON.parse($(script).text())); } catch { /* Other scripts can still contain events. */ }
    });
  }
  if (!rows.size) throw Error('No readable events');
  return [...rows.values()].sort((a,b) => a.starts_at.localeCompare(b.starts_at));
}

const cache = new Map();
export function readSchedule(url) {
  const now = Date.now();
  const existing = cache.get(url);
  if (existing && now < existing.until) return existing.promise;
  if (cache.size >= 256) cache.delete(cache.keys().next().value);
  const until = Math.floor((now + 9 * 3600000) / 86400000 + 1) * 86400000 - 9 * 3600000;
  const entry = { until, promise: download(url).then(body => parseSchedule(body, url)).catch(() => {
    entry.until = Math.min(until, Date.now() + 60000);
    return null;
  }) };
  cache.set(url, entry);
  return entry.promise;
}

const channels = new Map();
function channelLiveUrl(url) {
  if (!/^https:\/\/www\.youtube\.com\/(?:@|c\/|user\/)/.test(url ?? '')) return null;
  const cached = channels.get(url);
  if (cached && cached.until > Date.now()) return cached.promise;
  if (channels.size >= 256) channels.delete(channels.keys().next().value);
  const entry = { until: Date.now() + 86400000 };
  entry.promise = download(url).then(html => {
    const id = html.match(/"externalId"\s*:\s*"(UC[\w-]{22})"/)?.[1]
      ?? load(html)('meta[itemprop="channelId"]').attr('content');
    if (!/^UC[\w-]{22}$/.test(id ?? '')) throw Error('Unknown channel');
    return 'https://www.youtube.com/channel/' + id + '/live';
  }).catch(() => { entry.until = Date.now() + 60000; return null; });
  channels.set(url, entry);
  return entry.promise;
}

export async function withSchedules(settings) {
  await Promise.all(Object.values(settings.customGames).map(async game => {
    const [schedule, liveUrl] = await Promise.all([game.schedule_url ? readSchedule(game.schedule_url) : undefined, channelLiveUrl(game.url)]);
    if (game.schedule_url) {
      game.schedule = schedule;
      if (schedule?.some(row => !row.streams.length)) {
        const feeds = await Promise.all([game.url, game.twitch_url].map(channel => channelVideos(channel, download)));
        const labels = [game.name, game.tournament];
        if (/^https:\/\/(?:www\.)?callofdutyleague\.com\//i.test(game.schedule_url)) labels.push('Call of Duty League', 'CDL');
        game.schedule = schedule.map(row => {
          if (row.streams.length) return row;
          const streams = feeds.map(videos => matchingBroadcast(row, videos, labels)).filter(Boolean);
          for (const direct of [game.url,game.twitch_url]) {
            if (direct && /\/watch\?|\/videos\//.test(direct)) streams.push(direct);
          }
          return {...row, streams};
        });
      }
    }
    if (liveUrl) game.live_url = liveUrl;
  }));
  return settings;
}

export function startCatalogRefresh(catalog) {
  async function refresh() {
    try {
      await withSchedules({ customGames: await catalog() });
    } catch (error) {
      console.warn('대회 일정 갱신 실패', error.message);
    } finally {
      const day = 86400000;
      const untilMidnight = day - (Date.now() + 9 * 3600000) % day;
      setTimeout(refresh, untilMidnight).unref();
    }
  }
  void refresh();
}
