import snapshot from './microsoft-snapshot.json' with { type: 'json' };
import { load } from 'cheerio';

const dealsPage = 'https://www.microsoft.com/ko-kr/store/deals/games/pc';
const catalogSize = 120;
const cacheDuration = 24 * 60 * 60 * 1000;
const retryInterval = 10 * 60 * 1000;
const maxAge = 7 * cacheDuration;
let cachedCatalog;
let pendingCatalog;

function readWon(value) {
  const price = typeof value === 'string' && /^₩\s*([\d,]+)$/.exec(value.trim());
  return price ? Number(price[1].replaceAll(',', '')) : null;
}

async function fetchPage(offset, fetchStore) {
  const url = new URL(dealsPage);
  if (offset) url.searchParams.set('skipitems', String(offset));
  const response = await fetchStore(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Microsoft Store HTTP ${response.status}`);

  const $ = load(await response.text());
  const script = $('script').toArray()
    .map((element) => $(element).text().trim())
    .find((source) => /^window\.__List__\s*=/.test(source));
  if (!script) throw new Error('Microsoft Store list data is missing');

  const list = JSON.parse(script.replace(/^window\.__List__\s*=\s*/, '').replace(/;$/, ''));
  return validatePage(list, offset);
}

function validatePage(list, offset) {
  if (!Array.isArray(list.cards) || !Number.isInteger(list.totalProducts) ||
      Number(list.offset) !== offset || list.error) {
    throw new Error('Invalid Microsoft Store list data');
  }
  const { locale, department, deviceType, listName } = list.baseParams ?? {};
  if (locale?.toLowerCase() !== 'ko-kr' || department !== 'games' ||
      deviceType !== 'pc' || listName !== 'deals') {
    throw new Error('Microsoft Store response is not the Korean Windows PC game deals catalog');
  }
  return list;
}

export async function fetchMicrosoftCatalog(fetchStore = fetch) {
  let first;
  let firstPageOnly = false;
  try {
    first = await fetchPage(0, fetchStore);
  } catch {
    const response = await fetchStore('https://gameinfo-client.vercel.app/store-data/microsoft', {
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Microsoft catalog fallback unavailable');
    first = validatePage(await response.json(), 0);
    firstPageOnly = true;
  }
  const pages = [first];
  if (!firstPageOnly && first.cards.length) {
    const offsets = [50, 100, 150].filter(offset => offset < first.totalProducts);
    const results = await Promise.allSettled(offsets.map(offset => fetchPage(offset, fetchStore)));
    for (const result of results) if (result.status === 'fulfilled') pages.push(result.value);
  }
  return parseDeals(pages, first.checkedAt || new Date().toISOString());
}

function parseDeals(pages, checkedAt) {
  const deals = new Map();
  function addCards(cards) {
    for (const card of cards) {
      const originalPrice = readWon(card.price?.originalPrice);
      const salePrice = readWon(card.price?.currentPrice);
      const productUrl = typeof card.pdpUri === 'string' ? URL.parse(card.pdpUri) : null;
      if (card.inStock === false || !card.title || !/^[a-z0-9]{12}$/i.test(card.productId ?? '') ||
          productUrl?.origin !== 'https://www.microsoft.com' || !productUrl.pathname.startsWith('/ko-kr/p/') ||
          originalPrice === null || salePrice === null || originalPrice <= salePrice ||
          deals.has(card.productId)) continue;

      const cover = URL.parse(card.image?.uri ?? '');
      deals.set(card.productId, {
        store: 'microsoft',
        product_id: card.productId,
        title: card.title,
        image_url: cover?.protocol === 'https:' ? cover.href : null,
        offer_type: salePrice === 0 ? 'giveaway' : 'discount',
        original_price: originalPrice,
        sale_price: salePrice,
        discount_percent: Math.round((1 - salePrice / originalPrice) * 100) || null,
        ends_at: null,
        checked_at: checkedAt,
        product_url: productUrl.href,
      });
      if (deals.size === catalogSize) break;
    }
  }

  for (const page of pages) {
    addCards(page.cards);
    if (deals.size === catalogSize) break;
  }
  return [...deals.values()];
}

export async function getMicrosoftDeals() {
  if (cachedCatalog && Date.now() < cachedCatalog.expiresAt) return cachedCatalog.deals;

  pendingCatalog ??= fetchMicrosoftCatalog().then((deals) => {
    cachedCatalog = { deals, checkedAt: Date.now(), expiresAt: Date.now() + cacheDuration };
    return deals;
  }).catch(error => {
    const checkedAt = cachedCatalog?.checkedAt ?? Date.parse(snapshot.checkedAt);
    const fallbackUntil = checkedAt + maxAge;
    if (Date.now() >= fallbackUntil) throw error;
    const previous = cachedCatalog?.deals ?? parseDeals([snapshot], snapshot.checkedAt);
    const deals = previous.map(deal => ({
      ...deal, previous_check: true, fallback_until: new Date(fallbackUntil).toISOString(),
    }));
    cachedCatalog = { deals, checkedAt, expiresAt: Math.min(fallbackUntil, Date.now() + retryInterval) };
    return deals;
  }).finally(() => {
    pendingCatalog = undefined;
  });

  return pendingCatalog;
}
