import { betterAuth } from 'better-auth';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import express from 'express';
import { configureRecovery } from './recovery.js';
import pg from 'pg';
import { mountAdmin } from './admin-content.js';

const sessionSeconds = 60 * 60;
const esportsPreferences = '/api/me/esports';
const esportsGames = ['CS2', '리그 오브 레전드', '발로란트', '배틀그라운드'];
const selectableEsportsGames = [...esportsGames, '오버워치', '이터널 리턴', '도타 2', '로켓 리그'];
const interestLimit = 3;
const customGameLimit = 10;
const broadcastUrl = /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/i;
const youtubeChannelPath = /^\/(?:@(?:[\w.-]|%[\da-f]{2})+|(?:channel|c|user)\/[\w.-]+)(?:\/(?:live|streams))?$/i;

const gameKey = name => name.trim().normalize('NFKC').toLowerCase();
const slotKey = slot => slot?.url ? gameKey(slot.title) : null;

function visiblePreferences(settings = {}) {
  const allowed = url => !/(^|\.)chzzk\.naver\.com\.?$/i.test(URL.parse(url)?.hostname ?? '');
  const customGames = Object.fromEntries(Object.entries(settings.customGames ?? {}).filter(([, game]) => allowed(game.url)));
  const slots = (settings.slots ?? [null, null, null]).map(slot => slot?.url && !allowed(slot.url) ? null : slot);
  const keys = new Set([...Object.keys(customGames), ...slots.filter(slot => slot?.url).map(slotKey)]);
  const selectedGames = (settings.selectedGames ?? settings.games ?? []).filter(key => !key.startsWith('custom:') || keys.has(key.slice(7))).slice(0, interestLimit);
  return { ...settings, customGames, slots, selectedGames };
}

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
  const startsAt = body.starts_at;
  if (startsAt !== undefined && (typeof startsAt !== 'string' || !Number.isFinite(Date.parse(startsAt)) ||
      new Date(startsAt).toISOString() !== startsAt)) return null;
  return { name: name.trim(), url: watchUrl, starts_at: startsAt ?? null };
}

function parseEsportsPreferences(body) {
  const { games, slots } = body ?? {};
  if (!Array.isArray(games) || games.length > esportsGames.length ||
      !games.every(game => esportsGames.includes(game)) || !Array.isArray(slots) || slots.length !== 3) return null;
  const normalized = [];
  const used = new Set();
  for (const slot of slots) {
    if (slot === null) {
      normalized.push(null);
      continue;
    }
    const { match, title, url } = slot ?? {};
    const key = typeof match === 'string' && /^pandascore-[1-9]\d{0,15}$/.test(match) ? match
      : typeof url === 'string' && url.length <= 500 && broadcastUrl.test(url) &&
        typeof title === 'string' && title.trim() && title.length <= 120 ? url : null;
    if (!key || used.has(key)) return null;
    used.add(key);
    normalized.push(key === match ? { match } : { title: title.trim(), url });
  }
  return { games: [...new Set(games)], slots: normalized };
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
  const preferences = '/api/me/upcoming-games';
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
  const applyEdits = mountAdmin(app, pool, requireMember, req => auth.api.getSession({ headers: fromNodeHeaders(req.headers) }));
  app.use([preferences, esportsPreferences], requireMember);
  app.get(preferences, async (_req, res) => {
    const result = await pool.query('select cards from game_auth.upcoming_preferences where user_id=$1', [res.locals.member]);
    res.json(result.rows[0]?.cards ?? {});
  });
  app.put(preferences + '/:card', express.json({limit:'1mb'}), async (req, res) => {
    const key = req.params.card;
    if (!/^(?:(?:global|kr)-[123]|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(key)) return res.sendStatus(400);
    const { title, date, link, reset } = req.body ?? {};
    if (reset === true) {
      await pool.query('update game_auth.upcoming_preferences set cards=cards-$2::text where user_id=$1', [res.locals.member,key]);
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
      returning cards->$2 as card`, [res.locals.member,key,JSON.stringify(card)]);
    if (!result.rowCount) return res.sendStatus(409);
    res.json(result.rows[0].card);
  });
  app.get(esportsPreferences, async (_req, res) => {
    const result = await pool.query('select settings from game_auth.esports_preferences where user_id=$1', [res.locals.member]);
    res.json(visiblePreferences(result.rows[0]?.settings));
  });
  app.put(esportsPreferences, express.json({ limit: '8kb' }), async (req, res) => {
    const settings = parseEsportsPreferences(req.body);
    if (!settings) return res.sendStatus(400);
    await pool.query(`insert into game_auth.esports_preferences as p (user_id, settings)
      values ($1, $2::jsonb) on conflict (user_id) do update set settings = p.settings || excluded.settings`,
    [res.locals.member, JSON.stringify(settings)]);
    res.json(settings);
  });
  app.put(esportsPreferences + '/selection', express.json({ limit: '8kb' }), async (req, res) => {
    const { selectedGames } = req.body ?? {};
    if (!Array.isArray(selectedGames) || selectedGames.length > interestLimit ||
        selectedGames.some(game => typeof game !== 'string') || new Set(selectedGames).size !== selectedGames.length) {
      return res.sendStatus(400);
    }
    const member = res.locals.member;
    const result = await pool.query('select settings from game_auth.esports_preferences where user_id=$1', [member]);
    const settings = visiblePreferences(result.rows[0]?.settings);
    const available = new Set(selectableEsportsGames);
    for (const key of Object.keys(settings?.customGames ?? {})) available.add('custom:' + key);
    for (const slot of settings?.slots ?? []) {
      if (slot?.url) available.add('custom:' + slot.title.trim().normalize('NFKC').toLowerCase());
    }
    if (!selectedGames.every(game => available.has(game))) return res.sendStatus(400);
    await pool.query(`insert into game_auth.esports_preferences as p (user_id, settings)
      values ($1, jsonb_build_object('selectedGames', $2::jsonb))
      on conflict (user_id) do update set settings = p.settings || excluded.settings`,
    [member, JSON.stringify(selectedGames)]);
    res.json({ selectedGames });
  });
  async function manageGame(req, res) {
    const encodedKey = req.params.key;
    if (encodedKey !== undefined && !encodedKey.startsWith("custom:")) return res.sendStatus(404);
    const oldKey = encodedKey?.slice(7);
    if (oldKey === "") return res.sendStatus(404);
    const deleting = req.method === 'DELETE';
    const game = deleting ? null : parseCustomGame(req.body);
    if (!deleting && !game) return res.sendStatus(400);
    if (!oldKey && !game.starts_at) game.starts_at = new Date().toISOString();
    const key = game ? gameKey(game.name) : oldKey;
    if (game && selectableEsportsGames.some(name => gameKey(name) === key)) {
      return res.status(409).json({ code: 'duplicate' });
    }

    const member = res.locals.member;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`insert into game_auth.esports_preferences (user_id, settings)
        values ($1, '{}') on conflict (user_id) do nothing`, [member]);
      const { rows: [{ settings }] } = await client.query(
        'select settings from game_auth.esports_preferences where user_id=$1 for update', [member]);
      const visible = visiblePreferences(settings);
      const registered = new Set([...Object.keys(visible.customGames), ...visible.slots.map(slotKey).filter(Boolean)]);
      if (oldKey && !registered.has(oldKey)) {
        await client.query('ROLLBACK');
        return res.sendStatus(404);
      }
      if (!deleting && key !== oldKey && registered.has(key)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ code: 'duplicate' });
      }
      if (!oldKey && registered.size >= customGameLimit) {
        await client.query('ROLLBACK');
        return res.status(409).json({ code: 'registration_limit' });
      }

      const customGames = new Map(Object.entries(settings.customGames ?? {}));
      if (oldKey) customGames.delete(oldKey);
      if (game) customGames.set(key, game);
      const slots = oldKey ? (settings.slots ?? visible.slots).map(slot => slotKey(slot) === oldKey ? null : slot) : visible.slots;
      let selectedGames = visible.selectedGames;
      if (oldKey) {
        selectedGames = deleting ? selectedGames.filter(id => id !== 'custom:' + oldKey)
          : selectedGames.map(id => id === 'custom:' + oldKey ? 'custom:' + key : id);
      } else if (req.body.selectIfRoom === true && selectedGames.length < interestLimit) {
        selectedGames = [...selectedGames, 'custom:' + key];
      }
      const updated = { ...settings, customGames: Object.fromEntries(customGames), slots, selectedGames };
      await client.query('update game_auth.esports_preferences set settings=$2 where user_id=$1', [member, JSON.stringify(updated)]);
      await client.query('COMMIT');
      const result = visiblePreferences(updated);
      res.json(!oldKey && req.body.selectIfRoom !== true ? result.customGames : result);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  const gamePath = esportsPreferences + '/games';
  app.post(gamePath, express.json({ limit: '2kb' }), manageGame);
  app.put(gamePath + '/:key', express.json({ limit: '2kb' }), manageGame);
  app.delete(gamePath + '/:key', manageGame);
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
