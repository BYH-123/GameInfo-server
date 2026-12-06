import { scheduleUrl, startCatalogRefresh, withSchedules } from './linked-schedule.js';
import { betterAuth } from 'better-auth';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import express from 'express';
import { configureRecovery } from './recovery.js';
import pg from 'pg';
import { mountAdmin, requireAdmin } from './admin-content.js';

const sessionSeconds = 60 * 60;
const esportsPreferences = '/api/me/esports';
const esportsGames = ['CS2', '리그 오브 레전드', '발로란트', '배틀그라운드'];
const selectableEsportsGames = [...esportsGames, '오버워치', '이터널 리턴', '도타 2', '로켓 리그'];
const interestLimit = 3;

const broadcastUrl = /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/i;
const youtubeChannelPath = /^\/(?:@(?:[\w.-]|%[\da-f]{2})+|(?:channel|c|user)\/[\w.-]+)(?:\/(?:live|streams))?$/i;

const gameKey = name => name.trim().normalize('NFKC').toLowerCase();
function parseCustomGame(body) {
  const { name, url } = body ?? {};
  if (typeof name !== 'string' || !name.trim() || name.length > 80) return null;
  let watchUrl = null;
  if (url != null && url !== '') {
    const parsed = typeof url === 'string' && url.length <= 500 ? URL.parse(url) : null;
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port ||
        !(broadcastUrl.test(parsed.href) || (parsed.hostname === 'www.youtube.com' &&
          !parsed.search && !parsed.hash && youtubeChannelPath.test(parsed.pathname)))) return null;
    watchUrl = parsed.href;
  }
  const twitch = body.twitch_url || null;
  if (twitch && (typeof twitch !== 'string' || !/^https:\/\/(?:www\.)?twitch\.tv\/(?:[a-z0-9_]{1,25}|videos\/\d+)\/?$/i.test(twitch))) return null;
  const startsAt = body.starts_at;
  if (startsAt !== undefined && (typeof startsAt !== 'string' || !Number.isFinite(Date.parse(startsAt)) ||
      new Date(startsAt).toISOString() !== startsAt)) return null;
  const link = body.schedule_url ? scheduleUrl(body.schedule_url) : null;
  if (body.schedule_url && !link) return null;
  const tournament = body.tournament ?? '';
  if (typeof tournament !== 'string' || tournament.length > 120) return null;
  return { name: name.trim(), tournament: tournament.trim(), schedule_url: link, twitch_url: twitch, url: watchUrl, starts_at: startsAt ?? null };
}

export function mountAuth(app) {
  const env = process.env;
  const baseURL = env.BETTER_AUTH_URL || 'http://localhost:5173';
  app.use('/api/auth', (req, res, next) => {
    req.headers['x-game-client-ip'] = req.ip;
    res.set('Cache-Control', 'no-store');
    next();
  });

  if (!env.AUTH_DATABASE_URL || !env.BETTER_AUTH_SECRET) {
    app.use('/api/auth', (_req, res) => res.status(503).json({ message: '회원 기능 설정이 필요합니다.' }));
    app.use(esportsPreferences, (_req, res) => res.sendStatus(503));
    return async (_section, rows) => rows;
  }

  const socialProviders = {};
  for (const provider of ['google', 'naver']) {
    const key = provider.toUpperCase();
    const clientId = env[key + '_CLIENT_ID'];
    const clientSecret = env[key + '_CLIENT_SECRET'];
    if (clientId && clientSecret) socialProviders[provider] = { clientId, clientSecret };
  }
  let existingSessionsCapped = false;
  const pool = new pg.Pool({
    connectionString: env.AUTH_DATABASE_URL,
    onConnect: async (client) => {
      await client.query('SET search_path TO game_auth');
      if (!existingSessionsCapped) {
        await client.query(`UPDATE game_auth.session
          SET "expiresAt" = "createdAt" + interval '1 hour'
          WHERE "expiresAt" > "createdAt" + interval '1 hour'`);
        existingSessionsCapped = true;
      }
    },
  });
  pool.on('error', () => console.error('회원 DB 연결이 종료되었습니다.'));
  const auth = betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: pool,
    session: { expiresIn: sessionSeconds, disableSessionRefresh: true },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => ({
            data: {
              ...session,
              expiresAt: new Date(Math.min(session.expiresAt.getTime(), session.createdAt.getTime() + sessionSeconds * 1000)),
            },
          }),
        },
      },
    },
    advanced: { ipAddress: { ipAddressHeaders: ['x-game-client-ip'] } },
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128, ...configureRecovery(app, pool, env, baseURL) },
    account: { accountLinking: { enabled: false } },
    rateLimit: { enabled: true },
    socialProviders,
  });
  const requireMember = async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) return res.sendStatus(401);
    res.locals.member = session.user.id;
    next();
  };
  app.get('/api/me/profile', requireMember, async (_req,res) => {
    const { rows } = await pool.query(`select u.name,u.email,
      exists(select 1 from game_auth.account a where a."userId"=u.id and a."providerId"='credential') as password
      from game_auth."user" u where u.id=$1`,[res.locals.member]);
    if (!rows.length) return res.sendStatus(404);
    res.json(rows[0]);
  });
  const catalogSection = 'esports_catalog';
  async function catalog() {
    const { rows } = await pool.query('select item_id,patch from game_auth.content_edits where section=$1 order by item_id', [catalogSection]);
    return Object.fromEntries(rows.map(row => [row.item_id, row.patch]));
  }
  startCatalogRefresh(catalog);
  const applyEdits = mountAdmin(app, pool, requireMember, req => auth.api.getSession({ headers: fromNodeHeaders(req.headers) }), {catalog, catalogSection, parseCustomGame, gameKey, selectableEsportsGames});
  const settingsRouter = express.Router();
  app.use('/api/admin/members/:id/settings', requireMember, requireAdmin, async (req, res, next) => {
    const target = req.params.id;
    const result = await pool.query('select 1 from game_auth."user" where id=$1', [target]);
    if (!result.rowCount) return res.sendStatus(404);
    res.locals.settingsOwner = target;
    next();
  }, settingsRouter);
  app.use('/api/me', requireMember, (_req, res, next) => {
    res.locals.settingsOwner = res.locals.member;
    next();
  }, settingsRouter);
  settingsRouter.get('/upcoming-games', async (_req, res) => {
    const result = await pool.query('select cards from game_auth.upcoming_preferences where user_id=$1', [res.locals.settingsOwner]);
    res.json(result.rows[0]?.cards ?? {});
  });
  settingsRouter.put('/upcoming-games/:card', express.json({limit:'1mb'}), async (req, res) => {
    const key = req.params.card;
    if (!/^(?:(?:global|kr)-[123]|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(key)) return res.sendStatus(400);
    const { title, date, link, reset } = req.body ?? {};
    if (reset === true) {
      await pool.query('update game_auth.upcoming_preferences set cards=cards-$2::text where user_id=$1', [res.locals.settingsOwner,key]);
      return res.sendStatus(204);
    }
    if (typeof title !== 'string' || !title.trim() || title.length > 120 ||
        typeof date !== 'string' || (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) ||
        (date && (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date)) ||
        typeof link !== 'string' || link.length > 2048 || (link && (!URL.canParse(link) || new URL(link).protocol !== 'https:'))) return res.sendStatus(400);
    const { photo } = req.body;
    if (photo != null && (typeof photo !== 'string' || photo.length > 1000000 ||
        !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(photo))) return res.sendStatus(400);
    const card = {title:title.trim(),date,link};
    if (photo !== undefined) card.photo = photo;
    const result = await pool.query(`insert into game_auth.upcoming_preferences as p(user_id,cards)
      values ($1,jsonb_build_object($2::text,$3::jsonb))
      on conflict(user_id) do update set cards=jsonb_set(p.cards, array[$2::text],
        jsonb_strip_nulls(coalesce(p.cards->$2, '{}'::jsonb) || $3::jsonb))
      where p.cards ? $2 or (select count(*) from jsonb_object_keys(p.cards)) < 5
      returning cards->$2 as card`, [res.locals.settingsOwner,key,JSON.stringify(card)]);
    if (!result.rowCount) return res.sendStatus(409);
    res.json(result.rows[0].card);
  });
  app.get('/api/me/esports', async (_req, res) => {
    const result = await pool.query('select settings from game_auth.esports_preferences where user_id=$1', [res.locals.settingsOwner]);
    const settings = result.rows[0]?.settings ?? {};
    const customGames = await catalog();
    const selectedGames = (settings.selectedGames ?? settings.games ?? []).filter(id =>
      selectableEsportsGames.includes(id) || id.startsWith('catalog:') && Object.hasOwn(customGames,id.slice(8))).slice(0,interestLimit);
    res.json(await withSchedules({ customGames, selectedGames }));
  });
  app.put('/api/me/esports/selection', express.json({ limit: '8kb' }), async (req, res) => {
    const { selectedGames } = req.body ?? {};
    if (!Array.isArray(selectedGames) || selectedGames.length > interestLimit ||
        selectedGames.some(game => typeof game !== 'string') || new Set(selectedGames).size !== selectedGames.length) {
      return res.sendStatus(400);
    }
    const member = res.locals.settingsOwner;
    const available = new Set([...selectableEsportsGames, ...Object.keys(await catalog()).map(key => 'catalog:' + key)]);
    if (!selectedGames.every(game => available.has(game))) return res.sendStatus(400);
    await pool.query(`insert into game_auth.esports_preferences as p (user_id, settings)
      values ($1, jsonb_build_object('selectedGames', $2::jsonb))
      on conflict (user_id) do update set settings = p.settings || excluded.settings`,
    [member, JSON.stringify(selectedGames)]);
    res.json({ selectedGames });
  });
  app.all('/api/auth/*splat', toNodeHandler(async (request) => {
    const response = await auth.handler(request);
    const cookies = response.headers.getSetCookie();
    if (!cookies.length) return response;
    const headers = new Headers(response.headers);
    headers.delete('set-cookie');
    for (let cookie of cookies) {
      // Leave expired logout cookies intact so the browser removes them immediately.
      if (/^(?:__Secure-)?better-auth\.session_token=[^;]/.test(cookie)) {
        cookie = cookie.replace(/;\s*(?:Max-Age|Expires)=[^;]*/gi, '');
      }
      headers.append('set-cookie', cookie);
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }));
  return applyEdits;
}
