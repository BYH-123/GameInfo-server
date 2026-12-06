import { mountReports } from './support-reports.js';
import express from 'express';
import { createHash } from 'node:crypto';

const fields = {
  upcoming: { image_url:'image', title:'text', source_url:'url', releases:'releases' },
  deals: { image_url:'image', title:'text', product_url:'url', original_price:'price', sale_price:'price', discount_percent:'percent', price_note:'optional', ends_at:'optionalTime' },
  esports: { title:'text', game:'text', watch_url:'esportsUrl', event_url:'esportsUrl', starts_at:'time' },
  news: { title:'text', summary:'optional', category:'text', source_name:'text', source_url:'url' },
};
const identity = {
  upcoming: r => [r.audience, r.slot, r.slug],
  deals: r => [r.store, r.product_id, r.offer_type],
  esports: r => r.slug,
  news: r => r.source_url,
};
function validDate(v) {
  return typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
}
function valid(type, v) {
  switch (type) {
    case 'text': return typeof v === 'string' && !!v.trim() && v.length <= 250;
    case 'optional': return typeof v === 'string' && v.length <= 3000;
    case 'esportsUrl': return v === null || valid('url', v) && !/(^|\.)chzzk\.naver\.com\.?$/i.test(new URL(v).hostname);
    case 'image': return v === null || valid('url',v) || typeof v === 'string' && v.length <= 1000000 &&
      /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(v);
    case 'optionalUrl': if (v === null) return true;
    case 'url': return typeof v === 'string' && v.length <= 2048 && URL.canParse(v) && new URL(v).protocol === 'https:';
    case 'price': return v === null || Number.isSafeInteger(v) && v >= 0;
    case 'percent': return v === null || Number.isInteger(v) && v >= 0 && v <= 100;
    case 'optionalTime': if (v === null) return true;
    case 'time': return typeof v === 'string' && validDate(v.slice(0,10)) && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
    case 'releases': return Array.isArray(v) && v.length <= 24 && v.every(r => r && valid('text',r.platform) &&
      (r.release_date === null || validDate(r.release_date)) && (r.release_year == null || Number.isInteger(r.release_year) && r.release_year >= 1970 && r.release_year <= 9999) &&
      typeof r.confirmed_released === 'boolean' && Object.keys(r).every(k => ['platform','release_year','release_date','confirmed_released'].includes(k)));
    default: return false;
  }
}
export function mountAdmin(app, pool, requireMember, getSession) {
  const adminId = process.env.GAME_ADMIN_USER_ID?.trim();
  const isAdmin = res => !!adminId && res.locals.member === adminId;
  app.get('/api/me/admin', requireMember, (_req,res) => res.json({ admin:isAdmin(res) }));
  app.use('/api/admin', requireMember, (_req,res,next) => isAdmin(res) ? next() : res.sendStatus(403));
  const guestGames = ['CS2','리그 오브 레전드','발로란트','배틀그라운드','오버워치','이터널 리턴','도타 2','로켓 리그'];
  app.get('/api/esports-guest', async (_req,res) => {
    const result = await pool.query("select patch from game_auth.content_edits where section='guest_esports' and item_id='selection'");
    res.set('Cache-Control','no-store').json(result.rows[0]?.patch ?? guestGames.slice(1,4).map(game=>({game,slug:''})));
  });
  app.put('/api/admin/esports-guest', express.json({limit:'4kb'}), async (req,res) => {
    const picks = req.body;
    if (!Array.isArray(picks) || picks.length !== 3 ||
        !picks.every(p=>guestGames.includes(p?.game) && typeof p.slug==='string' && p.slug.length<=250) ||
        new Set(picks.map(p=>p.game)).size !== 3) return res.sendStatus(400);
    await pool.query("insert into game_auth.content_edits(section,item_id,patch) values ('guest_esports','selection',$1) on conflict(section,item_id) do update set patch=excluded.patch",
      [JSON.stringify(picks.map(({game,slug})=>({game,slug})))]);
    res.sendStatus(204);
  });
  mountReports(app, pool, getSession);
  app.get('/api/admin/members', async (req,res) => {
    const offset = Number(req.query.offset ?? 0);
    const search = req.query.q ?? '';
    if (!Number.isSafeInteger(offset) || offset < 0 || typeof search !== 'string' || search.length > 200) return res.sendStatus(400);
    const result = await pool.query(`select u.id,u.name,u.email,u."createdAt",
      coalesce(m.login_count,0)::int as "loginCount",m.last_login_at as "lastLogin",
      (select count(*)::int from game_auth.support_reports r where r.reporter_id=u.id and r.category<>'question') as "reportCount",
      (select count(*)::int from game_auth.support_reports r where r.reporter_id=u.id and r.category='question') as "questionCount",
      array(select distinct a."providerId" from game_auth.account a where a."userId"=u.id order by 1) as providers
      from game_auth."user" u left join game_auth.member_usage m on m.user_id=u.id where strpos(lower(u.name),lower($1))>0 or strpos(lower(u.email),lower($1))>0 or $1=''
      order by u."createdAt" desc,u.id limit 31 offset $2`, [search.trim(),offset]);
    res.json({members:result.rows.slice(0,30).map(user => ({...user, admin:user.id===adminId})),more:result.rows.length>30});
  });
  app.patch('/api/admin/members/:id', express.json({limit:'2kb'}), async (req,res) => {
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) return res.sendStatus(400);
    const result = await pool.query('update game_auth."user" set name=$1,"updatedAt"=now() where id=$2 returning id',[name.trim(),req.params.id]);
    res.sendStatus(result.rowCount ? 204 : 404);
  });
  app.delete('/api/admin/members/:id', async (req,res) => {
    if (req.params.id === adminId) return res.sendStatus(403);
    const result = await pool.query('delete from game_auth."user" where id=$1',[req.params.id]);
    res.sendStatus(result.rowCount ? 204 : 404);
  });
  const path = '/api/admin/content/:section/:id';
  app.use(path, (req,res,next) => Object.hasOwn(fields,req.params.section) && /^[a-f0-9]{64}$/.test(req.params.id) ? next() : res.sendStatus(400));
  app.put(path, express.json({limit:'1mb'}), async (req,res) => {
    const {section,id} = req.params;
    const patch = req.body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
      !Object.entries(patch).every(([k,v]) => Object.hasOwn(fields[section],k) && valid(fields[section][k],v))) return res.sendStatus(400);
    await pool.query(`insert into game_auth.content_edits as e (section,item_id,patch) values ($1,$2,$3)
      on conflict(section,item_id) do update set patch=e.patch || excluded.patch`,[section,id,JSON.stringify(patch)]);
    res.sendStatus(204);
  });
  app.delete(path, async (req,res) => {
    await pool.query('delete from game_auth.content_edits where section=$1 and item_id=$2',[req.params.section,req.params.id]);
    res.sendStatus(204);
  });
  return async function applyEdits(section, rows) {
    if (!rows.length) return rows;
    const ids = rows.map(row => createHash('sha256').update(JSON.stringify(identity[section](row))).digest('hex'));
    let edits;
    try {
      edits = await pool.query('select item_id,patch from game_auth.content_edits where section=$1 and item_id=any($2::text[])',[section,ids]);
    } catch (error) {
      if (error.code === '42P01') return rows;
      throw error;
    }
    const patches = new Map(edits.rows.map(r => [r.item_id,r.patch]));
    return rows.map((row,i) => {
      const patch = patches.get(ids[i]);
      const edited = {...row,...patch,admin_id:ids[i],admin_edited:!!patch};
      if (patch?.image_url === null) edited.image_url = row.image_url;
      if (section === 'upcoming' && patch?.releases) edited.manual_releases = true;
      if (section === 'esports' && patch && 'watch_url' in patch) edited.streams = patch.watch_url ? [patch.watch_url] : [];
      return edited;
    });
  };
}