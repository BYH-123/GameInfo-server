import { load } from 'cheerio';

const dayMs = 86_400_000;
const sources = { ea: eaDeals, ubisoft: ubisoftDeals };
const cache = new Map();

async function request(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Store HTTP ' + response.status);
  return response;
}

async function eaDeals() {
  const url = 'https://www.ea.com/ko/sales/deals';
  const $ = load(await (await request(url)).text());
  const cards = $('a[href^="/ko/games/"][class*="Card_headlessButton"]');
  if (!cards.length) {
    const message = $('main').text();
    if (/현재.{0,12}(할인|특가).{0,12}없/.test(message)) return [];
    throw new Error('EA sale cards unavailable');
  }
  return cards.toArray().flatMap(element => {
    const card = $(element);
    const title = card.find('h3').first().text().trim();
    const discount = card.find('[class*="PriceBadge_discountWrapper"]').first().text();
    const percent = Number(/-(\d+)%/.exec(discount)?.[1]);
    if (!title || !(percent > 0 && percent <= 100) || !card.text().includes('기본 게임')) return [];
    const path = card.attr('href');
    return [{ product_id: path, title, product_url: new URL(path, url).href,
      original_price: null, sale_price: null, discount_percent: percent,
      image_url: card.find('img').first().attr('src'), price_note: '지역별 가격은 EA 스토어에서 확인' }];
  });
}

async function ubisoftDeals() {
  const html = await (await request('https://store.ubisoft.com/kr/deals')).text();
  const settings = JSON.parse(/window\.SitePreferences\s*=\s*(\{[^\n]+?\});/.exec(html)?.[1] ?? '{}');
  const index = JSON.parse(settings.ALGOLIA_INDEXES_V2 ?? '{}').ko_KR?.defaultIndex;
  const widget = load(html)('mooncake-data');
  const app = widget.attr('algolia-app-id');
  const key = widget.attr('algolia-api-key');
  if (!index || !key || !/^[a-z0-9]+$/i.test(app ?? '')) throw new Error('Ubisoft Korean catalog unavailable');
  const url = new URL('https://' + app.toLowerCase() + '-dsn.algolia.net/1/indexes/' + encodeURIComponent(index));
  url.searchParams.set('hitsPerPage','1000');
  url.searchParams.set('attributesToRetrieve','id,name,Edition,Platform,product_type,price,default_price,sale_price,promotion_percentage,sale_price_effective_date,link,image_link,availability');
  url.searchParams.set('attributesToHighlight','');
  const deals = [];
  let pages;
  for (let page = 0; ; page++) {
    url.searchParams.set('page', String(page));
    const data = await (await request(url, { 'X-Algolia-Application-Id': app, 'X-Algolia-API-Key': key })).json();
    if (!Array.isArray(data.hits) || !Number.isInteger(data.nbPages) || data.page !== page)
      throw new Error('Invalid Ubisoft catalog response');
    pages = data.nbPages;
    for (const game of data.hits) {
      const original = game.default_price?.KRW;
      const sale = game.sale_price?.KRW ?? game.price?.KRW;
      if (game.product_type !== 'Games' || !/^PC\b/i.test(game.Platform) || String(game.availability) !== '1' ||
          !Number.isFinite(original) || !Number.isFinite(sale) || sale < 0 || original <= sale ||
          !game.id || !game.name || !game.link?.startsWith('https://store.ubisoft.com/kr/')) continue;
      const [start,end] = String(game.sale_price_effective_date ?? '').split('/');
      if (end && (Date.parse(start) > Date.now() || Date.parse(end) <= Date.now())) continue;
      deals.push({ product_id: game.id, title: [game.name, game.Edition].filter(Boolean).join(' · '),
        product_url: game.link, original_price: original, sale_price: sale,
        discount_percent: Math.round(100 * (1-sale/original)), image_url: game.image_link,
        ends_at: end && Number.isFinite(Date.parse(end)) ? new Date(end).toISOString() : null });
    }
    if (page + 1 >= pages) return deals;
  }
}

export function getExtraStoreDeals(store) {
  const day = Math.floor((Date.now() + 9 * 3600000) / dayMs);
  const current = cache.get(store);
  if (current?.day === day && (!current.retryAt || current.retryAt > Date.now())) return current.promise;
  const entry = { day };
  entry.promise = sources[store]().then(rows => {
    const checked_at = new Date().toISOString();
    return [...new Map(rows.map(row => [row.product_id, { store, offer_type: 'discount', ends_at: null, checked_at, ...row }])).values()];
  }).catch(error => {
    entry.retryAt = Date.now() + 600000;
    throw error;
  });
  cache.set(store, entry);
  return entry.promise;
}

export function startStoreRefresh() {
  const refresh = () => Promise.allSettled(Object.keys(sources).map(getExtraStoreDeals));
  void refresh();
  setInterval(refresh, 600000).unref();
}
