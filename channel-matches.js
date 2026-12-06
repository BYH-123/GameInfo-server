// Only inspect broadcasts listed by the registered channel. All times below are UTC milliseconds.
const hour = 3600000;
const cache = new Map();
function normalized(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function matchingBroadcast(row, videos, competition) {
  const time = Date.parse(row.starts_at);
  const teams = row.title.split(/\s+(?:vs\.?|versus|대)\s+/i).map(normalized);
  const scored = [];
  for (const video of videos) {
    const title = normalized(video.title);
    if (/\b(highlights?|recap|preview|reaction)\b|하이라이트/.test(title)) continue;
    const distance = time - video.start;
    const bothTeams = teams.length === 2 && teams.every(team => team.length > 1 && title.includes(team));
    const inSession = distance >= -15 * 60000 && time <= (video.end || video.start + 15 * 60000);
    const sameTitle = normalized(row.title).length >= 5 && title.includes(normalized(row.title));
    const league = competition.some(name => name && normalized(name).length >= 3 && title.includes(normalized(name)));
    if ((bothTeams || sameTitle) && Math.abs(distance) <= 12 * hour) scored.push({video, score:2});
    else if (inSession && league && !/\s(?:vs\.?|versus)\s/i.test(video.title)) scored.push({video, score:1});
  }
  const best = Math.max(...scored.map(item => item.score));
  const winners = scored.filter(item => item.score === best);
  return winners.length === 1 ? winners[0].video.url : null;
}

async function youtubeVideos(channel, download) {
  const listing = channel.replace(/\/(?:streams|live)\/?$/, '').replace(/\/$/, '') + '/streams';
  const html = await download(listing);
  const data = html.match(/(?:var\s+)?ytInitialData\s*=\s*(\{[^]*?\});\s*<\/script>/)?.[1];
  if (!data) return [];
  const tabs = JSON.parse(data).contents?.twoColumnBrowseResultsRenderer?.tabs ?? [];
  const grid = tabs.find(tab => tab.tabRenderer?.selected)?.tabRenderer.content?.richGridRenderer?.contents ?? [];
  const videos = [];
  const ids = grid.map(item => item.richItemRenderer?.content?.videoRenderer?.videoId ??
    item.richItemRenderer?.content?.lockupViewModel?.contentId).filter(id => /^[\w-]{11}$/.test(id ?? '')).slice(0,12);
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i,i+4).map(async id => {
      const url = 'https://www.youtube.com/watch?v=' + id;
      try {
        const page = await download(url);
        const json = page.match(/ytInitialPlayerResponse\s*=\s*(\{[^]*?\});\s*(?:var\s|<\/script>)/)?.[1];
        if (!json) return;
        const player = JSON.parse(json);
        const details = player.videoDetails;
        const live = player.microformat?.playerMicroformatRenderer?.liveBroadcastDetails;
        const start = Date.parse(live?.startTimestamp);
        if (details?.videoId !== id || !details.title || !Number.isFinite(start)) return;
        videos.push({title:details.title, url, start, end:Date.parse(live.endTimestamp) || (details.isLive ? Date.now() : 0)});
      } catch { /* An individual video may be private. */ }
    }));
  }
  return videos;
}

let twitchToken;
async function twitchVideos(channel) {
  const id = process.env.TWITCH_CLIENT_ID;
  const secret = process.env.TWITCH_CLIENT_SECRET;
  if (!id || !secret) return [];
  if (!twitchToken || twitchToken.until < Date.now()) {
    const response = await fetch('https://id.twitch.tv/oauth2/token', {method:'POST', signal:AbortSignal.timeout(5000),
      body:new URLSearchParams({client_id:id,client_secret:secret,grant_type:'client_credentials'})});
    if (!response.ok) throw Error('Twitch authorization unavailable');
    const token = await response.json();
    twitchToken = {value:token.access_token, until:Date.now() + (token.expires_in - 60)*1000};
  }
  async function helix(path) {
    const response = await fetch('https://api.twitch.tv/helix/' + path, {signal:AbortSignal.timeout(5000),
      headers:{'Client-ID':id, Authorization:'Bearer ' + twitchToken.value}});
    if (!response.ok) { if (response.status === 401) twitchToken = null; throw Error('Twitch unavailable'); }
    return (await response.json()).data;
  }
  const login = new URL(channel).pathname.split('/')[1];
  const [users, live] = await Promise.all([helix('users?login='+encodeURIComponent(login)),helix('streams?user_login='+encodeURIComponent(login))]);
  if (!users[0]) return [];
  const archives = await helix('videos?type=archive&first=20&user_id='+encodeURIComponent(users[0].id));
  const videos = archives.filter(item => !live.some(stream => stream.id === item.stream_id)).map(item => {
    const [,h,m,s] = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(item.duration) ?? [];
    const start = Date.parse(item.created_at);
    return {title:item.title,url:item.url,start,end:start+(Number(h||0)*3600+Number(m||0)*60+Number(s||0))*1000};
  });
  return videos.concat(live.map(item => ({title:item.title,url:channel,start:Date.parse(item.started_at),end:Date.now()})));
}

export function channelVideos(channel, download) {
  if (!channel || /\/watch\?|\/videos\//.test(channel)) return [];
  const entry = cache.get(channel);
  if (entry && Date.now() < entry.until) return entry.promise;
  const next = {until:Date.now()+15*60000};
  next.promise = (new URL(channel).hostname.endsWith('twitch.tv') ? twitchVideos(channel) : youtubeVideos(channel, download))
    .catch(() => { next.until = Date.now()+60000; return []; });
  if (cache.size >= 256) cache.delete(cache.keys().next().value);
  cache.set(channel,next);
  return next.promise;
}
