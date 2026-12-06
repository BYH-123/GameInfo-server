import { createUpcomingCatalog } from './upcoming-catalog.js';
import { getExtraStoreDeals, startStoreRefresh } from './extra-store-deals.js';
import { getMicrosoftDeals } from './microsoft-deals.js';
import { addEsportsBroadcastFallback, createTodayMatches } from './esports-today.js';
import { createGameNewsCache } from './game-news.js';
import { mountAuth } from './auth.js';
import express from 'express';
import { getSteamDeals } from './steam-deals.js';
import { createClient } from '@supabase/supabase-js';
import { parseSteamReleaseDate } from './sync-steam-release-dates.js';

const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, PORT = 3000 } = process.env;

if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
  throw new Error('Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in server/.env.');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const app = express();
const applyEdits = mountAuth(app);
const gameNews = createGameNewsCache();
const todayMatches = createTodayMatches(process.env.PANDASCORE_API_TOKEN);

// Cache store checks across cards and coalesce simultaneous requests.
const steamStatus = new Map();
const dailyCatalog = createUpcomingCatalog(supabase, applyEdits);
app.get('/api/release-status/:id', async (req, res) => {
  const { id } = req.params;
  if (!/^[1-9]\d{0,9}$/.test(id)) return res.sendStatus(400);
  const now = Date.now();
  let entry = steamStatus.get(id);
  if (!entry || entry.until <= now) {
    for (const [key, value] of steamStatus) if (value.until <= now) steamStatus.delete(key);
    if (steamStatus.size >= 1000) return res.sendStatus(429);
    const pending = fetch('https://store.steampowered.com/api/appdetails?appids=' + id + '&filters=release_date&cc=KR&l=english',
      { signal: AbortSignal.timeout(5000), redirect: 'error' }).then(async response => {
      if (!response.ok) throw new Error();
      const release = (await response.json())[id]?.data?.release_date;
      if (typeof release?.coming_soon !== 'boolean') throw new Error();
      return { released: !release.coming_soon, date: parseSteamReleaseDate(release.date) };
    });
    entry = { pending, until: now + 3600000 };
    steamStatus.set(id, entry);
  }
  try { res.json(await entry.pending); }
  catch { entry.until = Math.min(entry.until, now + 60000); res.sendStatus(503); }
});

app.get('/api/upcoming-games', async (_request, response) => {
  response.set('Cache-Control', 'no-store');
  let data;
  try { data = await dailyCatalog(); }
  catch (error) {
    console.error('Upcoming games query failed:', error.message);
    return response.status(502).json({ error: '출시 예정 게임을 불러오지 못했습니다.' });
  }
  return response.json((await applyEdits('upcoming', data)).map((game) => ({
    ...game,
    platforms: game.releases.map((release) => release.platform),
    release_date: game.releases.find((release) => release.release_date)?.release_date ?? null,
  })));
});

const dealStores = ['steam', 'ea', 'ubisoft', 'microsoft'];

app.get('/api/deals', async (request, response) => {
  response.set('Cache-Control', 'no-store');
  const { store } = request.query;
  if (store !== undefined && !dealStores.includes(store)) {
    return response.status(400).json({ error: '지원하지 않는 스토어입니다.' });
  }

  if (request.query.catalog !== '1') {
    const query = supabase.from('game_deals')
      .select('store,product_id,title,offer_type,original_price,sale_price,discount_percent,ends_at,checked_at,product_url')
      .order('discount_percent', { ascending: false, nullsFirst: false })
      .order('title', { ascending: true })
      .order('store', { ascending: true })
      .order('product_id', { ascending: true })
      .order('offer_type', { ascending: true });

    const { data, error } = await (store ? query.eq('store', store) : query.in('store', dealStores));

    if (error) {
      console.error('Deals query failed:', error.message);
      return response.status(502).json({ error: '할인 목록을 불러오지 못했습니다.' });
    }

    return response.json(await applyEdits('deals', data));

  }

  const sources = {
    steam: getSteamDeals,
    microsoft: getMicrosoftDeals,
    ea: () => getExtraStoreDeals('ea'),
    ubisoft: () => getExtraStoreDeals('ubisoft'),
  };
  const stores = store ? [store] : Object.keys(sources);
  const results = await Promise.allSettled(stores.map((key) => sources[key]()));
  const unavailableStores = [];
  const liveDeals = [];

  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      liveDeals.push(...result.value);
    } else {
      const key = stores[index];
      unavailableStores.push(key);
      if (result.reason.status !== 403 || key === 'steam' || key === 'microsoft') {
        console.warn(`${key} discounts lookup failed:`, result.reason.message);
      }
    }
  }

  return response.json({
    deals: await applyEdits('deals', liveDeals),
    steamUnavailable: unavailableStores.includes('steam'),
    microsoftUnavailable: unavailableStores.includes('microsoft'),
    unavailableStores,
  });
});

app.get('/api/news', async (_request, response) => {
  response.set('Cache-Control', 'no-store');
  const latest = await gameNews.getArticles();
  if (latest) return response.json(await applyEdits('news', latest));

  const { data, error } = await supabase
    .from('industry_news')
    .select('title,summary,category,source_name,source_url,published_at')
    .order('published_at', { ascending: false })
    .order('source_url')
    .limit(50);

  if (error) {
    console.error('Industry news query failed:', error.message);
    return response.status(502).json({ error: '게임 산업 뉴스를 불러오지 못했습니다.' });
  }

  return response.json(await applyEdits('news', data));
});

app.get('/api/esports-events', async (request, response) => {
  response.set('Cache-Control', 'no-store');
  if (request.query.today === '1') {
    const snapshot = await todayMatches.getSnapshot();
    const edited = await applyEdits('esports', snapshot.matches.map(addEsportsBroadcastFallback));
    const matches = request.query.game === 'cs2' ? edited.filter(match => match.game === 'CS2') : edited;
    if (request.query.schedule === '1') return response.json({ ...snapshot, matches });
    if (matches.length || request.query.game === 'cs2') {
      if (!snapshot.scheduleAvailable) return response.sendStatus(502);
      return response.json(matches);
    }
  }
  const { data, error } = await supabase
    .from('esports_events')
    .select('slug,game,title,starts_at,last_day,event_url,watch_url')
    .gte('featured_order', 1)
    .order('featured_order');

  if (error) {
    console.error('Esports query failed:', error.message);
    return response.status(502).json({ error: '대회 목록을 불러오지 못했습니다.' });
  }

  return response.json(await applyEdits('esports', data.map(addEsportsBroadcastFallback)));
});

app.listen(Number(PORT), () => {
  console.log(`API listening on http://localhost:${PORT}`);
  startStoreRefresh();
  gameNews.start();
  todayMatches.startDailySchedule();
  const refresh = () => dailyCatalog().catch(error => console.warn('Upcoming sync failed:', error.message));
  void refresh();
  setInterval(refresh, 60 * 60 * 1000).unref();
});
