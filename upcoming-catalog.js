import pg from 'pg';
import { load } from 'cheerio';
import { parseSteamReleaseDate } from './sync-steam-release-dates.js';

const dayMs = 86400000;
const koreaDay = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
const steamId = url => /^https:\/\/store\.steampowered\.com\/app\/(\d+)/.exec(url)?.[1];

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('Steam HTTP ' + response.status);
  return response.json();
}

async function details(id) {
  const result = await json('https://store.steampowered.com/api/appdetails?cc=KR&l=english&appids=' + id);
  const game = result[id]?.data;
  if (typeof game?.release_date?.coming_soon !== 'boolean') throw new Error('Missing Steam status');
  return game;
}

async function wishlist(region) {
  const query = new URLSearchParams({ filter: 'popularwishlist', sort_by:'popularwishlist',
    category1:'998', cc:region, l:'english', start:'0', count:'50', infinite:'1' });
  const page = await json('https://store.steampowered.com/search/results/?' + query);
  const $ = load(page.results_html);
  return $('a[data-ds-appid]').map((_, el) => $(el).attr('data-ds-appid')).get().filter(id => /^\d+$/.test(id));
}

export async function buildSnapshot(base, previous, edit, today, lookup = details, ranked = wishlist) {
  const rows = [];
  const cache = new Map();
  const rankings = new Map();
  function once(map, key, fn) {
    if (!map.has(key)) map.set(key, fn(key).catch(() => null));
    return map.get(key);
  }
  for (const original of base) {
    const old = previous.find(row => row.audience === original.audience && row.slot === original.slot && row.base_slug === original.slug);
    let game = old?.replacement ? {...old, releases:old.releases.map(r => ({...r}))} : {...original};
    const [edited] = await edit('upcoming', [game]);
    const id = steamId(edited.source_url);
    const info = id && !edited.manual_releases ? await once(cache,id,lookup) : null;
    const releases = edited.releases.map(record => {
      let r = {...record};
      if (!edited.manual_releases && r.platform === 'Steam' && id) {
        if (info) {
          r.release_date = parseSteamReleaseDate(info.release_date.date);
          r.confirmed_released = !info.release_date.coming_soon;
        } else {
          r = old?.releases.find(item => item.platform === r.platform) ?? r;
        }
      } else if (!edited.manual_releases && r.release_date && r.release_date <= today) {
        r.confirmed_released = true;
      }
      return r;
    });
    game = {...game, releases, base_slug:original.slug};
    const dates = releases.filter(r => r.confirmed_released).map(r => r.release_date && r.release_date <= today ? r.release_date : old?.released_on || today);
    game.released_on = dates.sort()[0] ?? null;
    if (game.released_on && Date.parse(today) - Date.parse(game.released_on) >= 7 * dayMs) {
      const ids = await once(rankings, game.audience === 'kr' ? 'KR' : 'US', ranked);
      const used = new Set([...base,...previous,...rows].filter(r => r.audience === game.audience).map(r => steamId(r.source_url)));
      const horizon = new Date(today);
      horizon.setUTCMonth(horizon.getUTCMonth() + 6);
      for (const candidate of ids ?? []) {
        if (used.has(candidate)) continue;
        const next = await once(cache,candidate,lookup);
        if (next?.type !== 'game' || !next.release_date.coming_soon) continue;
        const date = parseSteamReleaseDate(next.release_date.date);
        if (game.slot === 3 && (!date || date < today || date > horizon.toISOString().slice(0,10))) continue;
        game = {audience:original.audience, slot:original.slot, category:original.category,
          base_slug:original.slug, replacement:true, slug:'steam-' + candidate, title:next.name,
          source_url:'https://store.steampowered.com/app/' + candidate + '/',
          releases:[{platform:'Steam', release_date:date, release_year:null}], released_on:null};
        break;
      }
    }
    rows.push(game);
  }
  return rows;
}

export function createUpcomingCatalog(supabase, edit) {
  const pool = process.env.AUTH_DATABASE_URL ? new pg.Pool({ connectionString: process.env.AUTH_DATABASE_URL, max:2 }) : null;
  let snapshot = {day:'', rows:[]};
  let pending;
  async function refresh(today) {
    const client = pool && await pool.connect();
    try {
      if (client) {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock(731035491)');
        await client.query('create table if not exists game_auth.upcoming_daily_catalog (id boolean primary key, day text not null, rows jsonb not null)');
        const saved = await client.query('select day,rows from game_auth.upcoming_daily_catalog where id=true');
        if (saved.rowCount) snapshot = saved.rows[0];
      }
      if (snapshot.day !== today) {
        const {data,error} = await supabase.from('upcoming_recommendation_slots')
          .select('audience,slot,game:upcoming_recommendation_games(slug,title,source_url,releases:upcoming_recommendation_releases(platform,release_date,release_year))')
          .order('audience').order('slot');
        if (error) throw error;
        const base = data.map(({audience,slot,game}) => ({...game,audience,slot,category:slot === 3 ? 'near_release' : 'anticipated'}));
        const rows = await buildSnapshot(base,snapshot.rows,edit,today);
        if (client) await client.query('insert into game_auth.upcoming_daily_catalog values(true,$1,$2) on conflict(id) do update set day=excluded.day,rows=excluded.rows',[today,JSON.stringify(rows)]);
        if (client) await client.query('commit');
        snapshot = {day:today,rows};
      } else if (client) await client.query('commit');
      return snapshot.rows;
    } catch (error) {
      if (client) await client.query('rollback');
      throw error;
    } finally { client?.release(); }
  }
  return function get() {
    const today = koreaDay();
    if (snapshot.day === today) return Promise.resolve(snapshot.rows);
    return pending ??= refresh(today).finally(() => { pending = null; });
  };
}
