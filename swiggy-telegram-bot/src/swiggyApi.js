const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { getHeaders, generateMatcher } = require('./cipher');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowserExecutable() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/data/data/com.termux/files/usr/bin/chromium-browser',
    '/data/data/com.termux/files/usr/bin/headless_shell',
    '/data/data/com.termux/files/usr/bin/chromium',
    process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'chromium-browser') : null,
    process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'headless_shell') : null,
    process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'chromium') : null,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function extractVariations(node, out, parentInfo = {}) {
  if (!node || typeof node !== 'object') return;

  // 1. Skip promotional InlineBanners and Sold-Out OOS widgets
  const cardType = node['@type'] || '';
  if (
    cardType.includes('InlineBanner') ||
    cardType.includes('OOSItemCollectionCard') ||
    node.adTag === 'SPONSORED'
  ) {
    return;
  }

  // 2. Skip individual sponsored ad products in search/category grids
  if (Array.isArray(node.badges) && node.badges.some((b) => b?.type === 'BADGE_TYPE_AD')) {
    return;
  }

  const currentParent = {
    productId: node.productId || node.product_id || (node.id && /^[A-Za-z0-9_-]{6,16}$/.test(node.id) ? node.id : null) || parentInfo.productId,
    parentProductId: node.parentProductId || node.parent_product_id || parentInfo.parentProductId,
    displayName: node.displayName || parentInfo.displayName
  };

  if (node.variations && Array.isArray(node.variations)) {
    for (const v of node.variations) {
      if (currentParent.parentProductId) v.parentProductId = currentParent.parentProductId;
      if (currentParent.productId) v.productId = currentParent.productId;
      if (currentParent.displayName) v.parentDisplayName = currentParent.displayName;
      out.push(v);
    }
  } else if (node.displayName && (node.price || node.offerPrice)) {
    if (currentParent.parentProductId) node.parentProductId = currentParent.parentProductId;
    if (currentParent.productId) node.productId = currentParent.productId;
    out.push(node);
  } else {
    Object.values(node).forEach((v) => extractVariations(v, out, currentParent));
  }
}

function parseItemsFromData(data) {
  if (!data?.data) return [];
  const rawList = [];
  extractVariations(data.data, rawList);
  if (!rawList.length) return [];

  const items = [];
  const seenSkus = new Set();

  for (const v of rawList) {
    if (v.inventory?.inStock === false) continue;
    const name = v.displayName;
    if (!name) continue;

    const rawSku = v.skuId || v.spinId;
    const skuId = rawSku || name;
    if (seenSkus.has(skuId)) continue;
    seenSkus.add(skuId);

    const mrp = parseFloat(v.price?.mrp?.units || v.price?.mrp || 0);
    const price = parseFloat(v.price?.offerPrice?.units || v.price?.offerPrice || 0);
    const discount = mrp > 0 ? ((mrp - price) / mrp) * 100 : 0;
    const roundedDiscount = Math.round(discount);

    const parentProductId = v.parentProductId || null;
    const rawProductId = v.productId || v.parentProductId || null;
    const candidateId = rawProductId || (rawSku && /^[A-Za-z0-9_-]{6,16}$/.test(rawSku) ? rawSku : null);
    const imageId = v.imageIds?.[0] || v.imageId || '';
    const imageUrl = imageId
      ? `https://media-assets.swiggy.com/swiggy/image/upload/fl_lossy,f_auto,q_auto,w_450,h_450,c_fit/${imageId}`
      : null;

    const searchLink = `https://www.swiggy.com/instamart/search?custom_back=true&query=${encodeURIComponent(name)}`;
    const itemLink = candidateId
      ? `https://www.swiggy.com/instamart/item/${candidateId}`
      : searchLink;

    items.push({
      skuId,
      productId: candidateId,
      name,
      parentProductId,
      podId: v.podId ? String(v.podId) : null,
      brand: v.brandName || v.brand || 'Instamart',
      pack: v.quantityDescription || '',
      price,
      mrp,
      discount: roundedDiscount,
      superCategory: v.superCategory || '',
      category: v.category || '',
      subCategory: v.subCategoryType || '',
      rating: v.rating?.value ? `${v.rating.value} ★` : null,
      ratingCount: v.rating?.count || null,
      imageUrl,
      itemLink,
      searchLink
    });
  }
  return items;
}

const INSTAMART_CATEGORIES = {
  veg: { name: 'Fresh Vegetables', tType: 'Speciality taxonomy 1', icon: '🥦' },
  fruits: { name: 'Fresh Fruits', tType: 'Speciality taxonomy 1', icon: '🍎' },
  dairy: { name: 'Dairy, Bread and Eggs', tType: 'Speciality taxonomy 1', icon: '🥛' },
  staples: { name: 'Atta, Rice and Dal', tType: 'taxonomy 5', icon: '🌾' },
  oils: { name: 'Oils and Ghee', tType: 'taxonomy 5', icon: '🛢️' },
  masalas: { name: 'Masalas', tType: 'taxonomy 5', icon: '🧂' },
  breakfast: { name: 'Cereals and Breakfast', tType: 'taxonomy 5', icon: '🥣' },
  snacks: { name: 'Chips and Namkeens', tType: 'taxonomy 10', icon: '🍿' },
  sweets: { name: 'Sweet Corner', tType: 'taxonomy 10', icon: '🍬' },
  chocolates: { name: 'Chocolates', tType: 'taxonomy 10', icon: '🍫' },
  drinks: { name: 'Cold Drinks and Juices', tType: 'taxonomy 10', icon: '🥤' },
  tea: { name: 'Tea, Coffee and Milk drinks', tType: 'taxonomy 10', icon: '☕' },
  cleaning: { name: 'Cleaning Essentials', tType: 'Speciality taxonomy 1', icon: '🧼' },
  personal: { name: 'Bath, Body and Hair', tType: 'taxonomy 14', icon: '✨' },
  pharma: { name: 'Health and Pharma', tType: 'taxonomy 14', icon: '💊' }
};

const NOICE_SUB_COLLECTIONS = [
  { id: '428607', name: 'NOICE Brand Store' },
  { id: '408822', name: 'Top Deals' },
  { id: '377503', name: 'Dairy, Bread Eggs & More' },
  { id: '377513', name: 'Chocolates & Ice Creams' },
  { id: '377515', name: 'Munchies' },
  { id: '395522', name: 'Atta & Ghee' },
  { id: '377517', name: 'Beverages' },
  { id: '377520', name: 'Spreads & Dips' },
  { id: '377510', name: 'Cakes & Cookies' },
  { id: '377514', name: 'Indian Sweets' },
  { id: '377516', name: 'Chocolates' },
  { id: '365176', name: 'Dry Fruits' },
  { id: '377519', name: 'Veg Frozen Food' },
  { id: '285297', name: 'Non Veg Frozen Food' },
  { id: '377521', name: 'Chutneys & Pickles' },
  { id: '359943', name: 'Coffee' },
  { id: '290645', name: 'Protein Bars' }
];

// Browser-backed scraper to reliably bypass Cloudflare / AWS WAF Challenge
async function scrapeWithBrowser(mode, storeConfig, options = {}) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error('No compatible browser executable found (Edge/Chrome/Chromium).');
  }

  const { sid, pid, secid } = storeConfig;
  const tmpProfile = path.join(os.tmpdir(), 'swiggy-bot-' + Math.random().toString(36).slice(2));

  const browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: 'new',
    userDataDir: tmpProfile,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0'
    ]
  });

  try {
    const page = await browser.newPage();
    if (process.env.SWIGGY_COOKIE) {
      const rawCookies = process.env.SWIGGY_COOKIE.split(';').map((c) => c.trim()).filter(Boolean);
      const cookieObjs = [];
      for (const pair of rawCookies) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          const name = pair.slice(0, eqIdx).trim();
          const value = pair.slice(eqIdx + 1).trim();
          if (name && value) {
            cookieObjs.push({ name, value, domain: '.swiggy.com', path: '/' });
            cookieObjs.push({ name, value, domain: '.instamart.in', path: '/' });
          }
        }
      }
      if (cookieObjs.length > 0) {
        await page.setCookie(...cookieObjs).catch(() => {});
      }
    }
    let navStatus = null;
    try {
      const navRes = await page.goto('https://instamart.in', { waitUntil: 'domcontentloaded', timeout: 35000 });
      navStatus = navRes ? navRes.status() : null;
    } catch (navErr) {
      console.warn(`[SwiggyAPI] Initial navigation warning (${mode}):`, navErr.message);
    }
    await sleep(5500);
    if (navStatus === 202 || navStatus === 403 || navStatus === 429) {
      console.warn(`[SwiggyAPI] Initial page returned HTTP ${navStatus}; waiting 8s for challenge/cooldown...`);
      await sleep(8000);
    }

    if (options.onProgress) {
      await page.exposeFunction('onBrowserProgress', (current, total, name) => {
        try { options.onProgress(current, total, name); } catch (e) {}
      });
    }

    const evaluateScrape = (targetSubcategories, targetKeywords, budgetMs = 180000) => page.evaluate(async (m, sid, pid, secid, opt) => {
      const baseOrigin = (window.location?.origin && window.location.origin.startsWith('http'))
        ? window.location.origin
        : 'https://instamart.in';
      const alpha = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      const rand5 = () => Math.floor(10000 + Math.random() * 90000).toString();
      const makeMatcher = () => {
        const raw = rand5() + Date.now().toString() + rand5();
        return raw.replace(/[a-zA-Z0-9]/g, (c) => alpha[(alpha.indexOf(c) + 7) % alpha.length]);
      };
      const pSleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const makeHeaders = () => ({
        'accept': '*/*',
        'content-type': 'application/json',
        'matcher': makeMatcher(),
        'x-build-version': '2.393.0'
      });

      if (m === 'noice') {
        const collections = opt.noiceCollections || [];
        const rawPages = [];
        const failedQueue = [];

        // Pass 1: Primary fetch with pacing
        for (let i = 0; i < collections.length; i++) {
          const coll = collections[i];
          let offset = 0;
          let keepPaging = true;
          let pageCount = 0;

          while (keepPaging && pageCount < 3) {
            pageCount++;
            const url = `https://instamart.in/api/instamart/collection/items?collectionId=${coll.id}&isMonetised=true&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&offset=${offset}&serviceLine=INSTAMART`;
            try {
              const res = await fetch(url, {
                headers: { 'accept': '*/*', 'content-type': 'application/json', 'matcher': makeMatcher(), 'x-build-version': '2.393.0' },
                credentials: 'include'
              });
              if (res.status === 200) {
                const json = await res.json();
                if (json?.data) {
                  rawPages.push(json);
                  const nextOffset = json.data?.pageOffset?.nextOffset;
                  if (nextOffset !== null && nextOffset !== undefined && nextOffset !== '' && Number(nextOffset) > offset) {
                    offset = Number(nextOffset);
                  } else {
                    keepPaging = false;
                  }
                } else {
                  keepPaging = false;
                }
              } else {
                failedQueue.push({ coll, offset });
                keepPaging = false;
              }
            } catch (e) {
              failedQueue.push({ coll, offset });
              keepPaging = false;
            }
            await pSleep(400 + Math.random() * 300);
          }
        }

        // Pass 2: Retry failed endpoints after cooldown
        if (failedQueue.length > 0) {
          await pSleep(2000);
          for (const item of failedQueue) {
            const url = `https://instamart.in/api/instamart/collection/items?collectionId=${item.coll.id}&isMonetised=true&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&offset=${item.offset}&serviceLine=INSTAMART`;
            try {
              const res = await fetch(url, {
                headers: { 'accept': '*/*', 'content-type': 'application/json', 'matcher': makeMatcher(), 'x-build-version': '2.393.0' },
                credentials: 'include'
              });
              if (res.status === 200) {
                const json = await res.json();
                if (json?.data) rawPages.push(json);
              }
            } catch (e) {}
            await pSleep(600 + Math.random() * 300);
          }
        }

        return { rawPages };
      }

      if (m === 'bazaar') {
        const rawPages = [];
        let offset = 0;
        let pageCount = 0;

        while (pageCount < 6) {
          pageCount++;
          const url = `https://instamart.in/api/instamart/collection/items?collectionId=397320&isMonetised=true&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&offset=${offset}&serviceLine=INSTAMART`;
          try {
            const res = await fetch(url, {
              headers: { 'accept': '*/*', 'content-type': 'application/json', 'matcher': makeMatcher(), 'x-build-version': '2.393.0' },
              credentials: 'include'
            });
            if (res.status !== 200) break;
            const json = await res.json();
            if (!json?.data) break;
            rawPages.push(json);

            const nextOffset = json.data?.pageOffset?.nextOffset;
            if (nextOffset !== null && nextOffset !== undefined && nextOffset !== '' && Number(nextOffset) > offset) {
              offset = Number(nextOffset);
            } else {
              break;
            }
          } catch (e) {
            break;
          }
          await pSleep(400 + Math.random() * 300);
        }
        return { rawPages };
      }

      if (m === 'category') {
        const cat = opt.categoryObj;
        const catUrl = `https://instamart.in/api/instamart/category-listing/v2?categoryName=${encodeURIComponent(cat.name)}&taxonomyType=${encodeURIComponent(cat.tType)}&offset=0&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}`;
        const catRes = await fetch(catUrl, {
          headers: { 'accept': '*/*', 'content-type': 'application/json', 'matcher': makeMatcher(), 'x-build-version': '2.393.0' },
          credentials: 'include'
        });
        const catJson = await catRes.json();
        const subs = [];
        if (catJson?.data?.cards) {
          for (const c of catJson.data.cards) {
            const card = c?.card?.card;
            if (card?.navigationTabs && Array.isArray(card.navigationTabs)) {
              for (const t of card.navigationTabs) {
                const name = t.name;
                const dl = t.deepLink || '';
                const match = dl.match(/filterId=([^&]+)/);
                const id = match ? decodeURIComponent(match[1]) : '';
                if (name && id) subs.push({ name, id });
              }
            }
          }
        }

        const rawPages = [];
        for (let i = 0; i < subs.length; i++) {
          const sub = subs[i];
          if (window.onBrowserProgress) {
            await window.onBrowserProgress(i + 1, subs.length, sub.name);
          }

          const filterUrl = `https://instamart.in/api/instamart/category-listing/filter/v2?storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&pageNo=0&offset=0&page_name=category_listing_filter`;
          const body = {
            categoryName: cat.name,
            filterName: sub.name,
            filterId: sub.id,
            taxonomyType: cat.tType,
            items_offset: "0",
            facets: [],
            sortAttribute: "discountPercentHighToLow"
          };

          try {
            const fRes = await fetch(filterUrl, {
              method: 'POST',
              headers: { 'accept': '*/*', 'content-type': 'application/json', 'matcher': makeMatcher(), 'x-build-version': '2.393.0' },
              body: JSON.stringify(body),
              credentials: 'include'
            });
            const fJson = await fRes.json();
            if (fJson?.data) rawPages.push(fJson);
          } catch (e) {}

          await pSleep(300 + Math.random() * 250);
        }

        return { rawPages, subcategoriesCount: subs.length };
      }

      if (m === 'aisles') {
        const stats = {
          statuses: {},
          empty200: 0,
          empty200Sample: null,
          lastError: null,
          failedSubcategories: [],
          failedKeywords: []
        };
        const deadline = Date.now() + (opt.budgetMs || 180000);

        const isRetryableFailure = (res) =>
          res.status === 429 || res.status === 403 || res.status === 202 || Boolean(res.empty200);

        const postJson = async (url, body) => {
          try {
            const res = await fetch(url, {
              method: 'POST',
              headers: makeHeaders(),
              body: JSON.stringify(body),
              credentials: 'include'
            });
            const key = String(res.status);
            stats.statuses[key] = (stats.statuses[key] || 0) + 1;
            const rawText = await res.text();
            let json = null;
            try { json = JSON.parse(rawText); } catch (e) {}
            if (res.status === 200 && json?.data) {
              return { ok: true, status: res.status, empty200: false, json };
            }
            const isEmpty200 = res.status === 200 && !json?.data;
            if (isEmpty200) {
              stats.empty200++;
              if (!stats.empty200Sample) {
                stats.empty200Sample = {
                  contentType: res.headers?.get('content-type') || '',
                  length: rawText.length,
                  wafAction: res.headers?.get('x-amzn-waf-action') || '',
                  xCache: res.headers?.get('x-cache') || '',
                  snippet: rawText.replace(/\s+/g, ' ').slice(0, 180)
                };
              }
            }
            return { ok: false, status: res.status, empty200: isEmpty200, json: null };
          } catch (e) {
            stats.statuses.error = (stats.statuses.error || 0) + 1;
            stats.lastError = e.message || String(e);
            return { ok: false, status: 0, empty200: false, json: null };
          }
        };

        const runBatchWithRetry = async (entries, buildRequest, reportProgress) => {
          const pages = [];
          const passConfigs = [
            { baseMin: 300, baseJitter: 200, throttleMin: 2000, rate429Min: 3000, cooldownMs: 7000, plainCooldownMs: 2000 },
            { baseMin: 450, baseJitter: 250, throttleMin: 2000, rate429Min: 3000, cooldownMs: 10000, plainCooldownMs: 3000 },
            { baseMin: 700, baseJitter: 300, throttleMin: 2500, rate429Min: 3500, cooldownMs: 0, plainCooldownMs: 0 }
          ];
          let pending = [...entries];
          let budgetExhausted = false;

          for (let passIdx = 0; passIdx < passConfigs.length && pending.length > 0 && !budgetExhausted; passIdx++) {
            const cfg = passConfigs[passIdx];
            const nextPending = [];
            let consecutiveFails = 0;
            let sawThrottle = false;

            for (let i = 0; i < pending.length; i++) {
              const entry = pending[i];
              if (Date.now() >= deadline) {
                nextPending.push(...pending.slice(i));
                budgetExhausted = true;
                break;
              }
              if (passIdx === 0 && reportProgress && window.onBrowserProgress) {
                await window.onBrowserProgress(i + 1, pending.length, entry.name);
              }
              const { url, body, meta } = buildRequest(entry);
              const res = await postJson(url, body);
              if (res.ok) {
                consecutiveFails = 0;
                res.json._meta = meta;
                pages.push(res.json);
              } else {
                consecutiveFails++;
                nextPending.push(entry);
                if (isRetryableFailure(res)) {
                  sawThrottle = true;
                  const minWait = res.status === 429 ? cfg.rate429Min : cfg.throttleMin;
                  await pSleep(minWait + Math.random() * 1200);
                }
                if (consecutiveFails >= 5 && i < pending.length - 1) {
                  nextPending.push(...pending.slice(i + 1));
                  break;
                }
              }
              await pSleep(cfg.baseMin + Math.random() * cfg.baseJitter);
            }

            pending = nextPending;
            if (pending.length > 0 && passIdx < passConfigs.length - 1 && !budgetExhausted && Date.now() < deadline) {
              const waitMs = sawThrottle ? cfg.cooldownMs : cfg.plainCooldownMs;
              if (waitMs > 0) await pSleep(waitMs);
            }
          }

          return { pages, failedEntries: pending };
        };

        const filterUrl = `${baseOrigin}/api/instamart/category-listing/filter/v2?storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&pageNo=0&offset=0&page_name=category_listing_filter`;
        const searchUrl = `${baseOrigin}/api/instamart/search/v2?offset=0&ageConsent=false&voiceSearchTrackingId=&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}`;

        const subResult = await runBatchWithRetry(
          opt.subcategories || [],
          (item) => ({
            url: filterUrl,
            body: {
              categoryName: item.category,
              filterName: item.name,
              filterId: item.id,
              taxonomyType: item.taxonomyType || 'taxonomy 5',
              items_offset: '0',
              facets: [],
              sortAttribute: 'discountPercentHighToLow'
            },
            meta: {
              category: item.category,
              subCategory: item.name,
              dealType: opt.dealType || 'essential',
              threshold: item.minDiscount || item.threshold,
              minDiscount: item.minDiscount || item.threshold
            }
          }),
          true
        );

        if (subResult.failedEntries.length > 0 && (opt.searchKeywords || []).length > 0 && Date.now() < deadline) {
          await pSleep(6000);
        }

        const kwResult = await runBatchWithRetry(
          opt.searchKeywords || [],
          (kw) => {
            const queryStr = typeof kw === 'string' ? kw : kw.query;
            const kwThreshold = typeof kw === 'object' ? (kw.minDiscount || kw.threshold) : null;
            let facets = [];
            if (typeof kw === 'object' && kw !== null) {
              if (Array.isArray(kw.facets)) {
                facets = kw.facets;
              } else if (Array.isArray(kw.types) && kw.types.length > 0) {
                facets = [{ id: 'type', facet_info: kw.types.map((t) => ({ value: t })) }];
              }
            }
            return {
              url: searchUrl,
              body: {
                facets,
                sortAttribute: 'discountPercentHighToLow',
                query: queryStr,
                search_results_offset: '0',
                page_type: 'INSTAMART_SEARCH_PAGE',
                is_pre_search_tag: false
              },
              meta: {
                dealType: opt.dealType || 'essential',
                query: queryStr,
                threshold: kwThreshold,
                minDiscount: kwThreshold
              }
            };
          },
          false
        );

        stats.failedSubcategories = subResult.failedEntries.map((item) => item.name || item.category || '');
        stats.failedKeywords = kwResult.failedEntries.map((kw) => (typeof kw === 'string' ? kw : kw.query));

        return {
          rawPages: [...subResult.pages, ...kwResult.pages],
          failedSubEntries: subResult.failedEntries,
          failedKeywordEntries: kwResult.failedEntries,
          stats,
          origin: baseOrigin
        };
      }

      if (m === 'keywords') {
        const keywordItems = opt.keywordItems || [];
        const rawPages = [];
        const total = keywordItems.length;

        for (let i = 0; i < total; i++) {
          const item = keywordItems[i];
          if (window.onBrowserProgress) {
            await window.onBrowserProgress(i + 1, total, item.query);
          }

          let offset = 0;
          let keepPaging = true;
          let pageCount = 0;

          while (keepPaging && pageCount < 2) {
            pageCount++;
            const searchUrl = `https://instamart.in/api/instamart/search/v2?offset=${offset / 32}&ageConsent=false&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}`;
            const searchBody = {
              facets: [],
              sortAttribute: 'discountPercentHighToLow',
              query: item.query,
              search_results_offset: String(offset),
              page_type: 'INSTAMART_SEARCH_PAGE'
            };

            try {
              const res = await fetch(searchUrl, {
                method: 'POST',
                headers: { 'accept': '*/*', 'content-type': 'application/json', 'matcher': makeMatcher(), 'x-build-version': '2.393.0' },
                body: JSON.stringify(searchBody),
                credentials: 'include'
              });

              if (res.status === 200) {
                const json = await res.json();
                if (json?.data) {
                  const varList = [];
                  const findVars = (node) => {
                    if (!node || typeof node !== 'object') return;
                    if (node.variations && Array.isArray(node.variations)) {
                      varList.push(...node.variations);
                    } else if (node.displayName && (node.price || node.offerPrice)) {
                      varList.push(node);
                    } else {
                      Object.values(node).forEach(findVars);
                    }
                  };
                  findVars(json.data);

                  if (!varList.length) {
                    keepPaging = false;
                    break;
                  }

                  let maxDisc = 0;
                  for (const v of varList) {
                    if (v.inventory?.inStock === false) continue;
                    const m = parseFloat(v.price?.mrp?.units || v.price?.mrp || 0);
                    const p = parseFloat(v.price?.offerPrice?.units || v.price?.offerPrice || 0);
                    const d = m > 0 ? ((m - p) / m) * 100 : 0;
                    if (d > maxDisc) maxDisc = d;
                  }

                  json._meta = { query: item.query, dealType: item.type, threshold: item.threshold };
                  rawPages.push(json);

                  // Early exit: if highest discount is below the threshold, no need for next page
                  if (maxDisc < item.threshold) {
                    keepPaging = false;
                  } else {
                    offset += 32;
                  }
                } else {
                  keepPaging = false;
                }
              } else {
                keepPaging = false;
              }
            } catch (e) {
              keepPaging = false;
            }

            await pSleep(350 + Math.random() * 200);
          }
        }

        return { rawPages };
      }

      return { rawPages: [] };
    }, mode, sid, pid, secid, {
      noiceCollections: NOICE_SUB_COLLECTIONS,
      categoryObj: options.categoryObj,
      keywordItems: options.keywordItems,
      subcategories: targetSubcategories,
      searchKeywords: targetKeywords,
      budgetMs,
      dealType: options.dealType,
      onProgress: !!options.onProgress
    });

    const formatListSample = (arr, limit = 15) => {
      if (!arr || arr.length === 0) return '';
      const head = arr.slice(0, limit).join(', ');
      return arr.length > limit ? `${head}, ... (+${arr.length - limit} more)` : head;
    };

    const logBrowserStats = (data, label, totalExpected = 0) => {
      if (!data?.stats) return;
      const statuses = data.stats.statuses || {};
      const pageCount = (data.rawPages || []).length;
      const hasNon200 = Object.keys(statuses).some((k) => k !== '200');
      const failedSubs = data.stats.failedSubcategories || [];
      const failedKws = data.stats.failedKeywords || [];
      if (pageCount === 0 || hasNon200 || data.stats.empty200 > 0 || failedSubs.length > 0 || failedKws.length > 0) {
        const expectedLabel = totalExpected > 0 ? `/${totalExpected} (${Math.round((pageCount / totalExpected) * 100)}%)` : '';
        console.warn(
          `[SwiggyAPI] ${label} (${options.campaignName || mode}) | Origin: ${data.origin} | Pages: ${pageCount}${expectedLabel} | Statuses: ${JSON.stringify(statuses)}` +
          (data.stats.empty200 ? ` | Empty200: ${data.stats.empty200}` : '') +
          (data.stats.lastError ? ` | LastErr: ${data.stats.lastError}` : '')
        );
        if (data.stats.empty200Sample) {
          console.warn(`[SwiggyAPI] ${label} Empty200 sample: ${JSON.stringify(data.stats.empty200Sample)}`);
        }
        if (failedSubs.length > 0) {
          console.warn(`[SwiggyAPI] ${label} Failed subcategories (${failedSubs.length}): ${formatListSample(failedSubs)}`);
        }
        if (failedKws.length > 0) {
          console.warn(`[SwiggyAPI] ${label} Failed keywords (${failedKws.length}): ${formatListSample(failedKws)}`);
        }
      }
    };

    const initialSubs = options.subcategories || [];
    const initialKws = options.searchKeywords || [];
    const totalExpected = mode === 'aisles' ? initialSubs.length + initialKws.length : 0;

    let scrapedData = await evaluateScrape(initialSubs, initialKws, 180000);
    logBrowserStats(scrapedData, 'Browser scrape', totalExpected);

    if (mode === 'aisles' && totalExpected > 0) {
      const missingSubs = scrapedData.failedSubEntries || [];
      const missingKws = scrapedData.failedKeywordEntries || [];
      const missingCount = missingSubs.length + missingKws.length;
      const gotPages = (scrapedData.rawPages || []).length;
      const shouldRecover = gotPages === 0 || (missingCount > 5 && missingCount > Math.floor(totalExpected * 0.2));

      if (shouldRecover && missingCount > 0) {
        console.warn(
          `[SwiggyAPI] Low coverage (${gotPages}/${totalExpected} pages, ${missingCount} missing) for ${options.campaignName || mode}; refreshing session and retrying missing endpoints...`
        );
        await sleep(6000);
        let recNavStatus = null;
        try {
          const recNavRes = await page.goto('https://instamart.in', { waitUntil: 'domcontentloaded', timeout: 35000 });
          recNavStatus = recNavRes ? recNavRes.status() : null;
        } catch (e) {
          console.warn(`[SwiggyAPI] Recovery navigation warning (${mode}):`, e.message);
        }
        await sleep(6000);
        if (recNavStatus === 202 || recNavStatus === 403 || recNavStatus === 429) {
          console.warn(`[SwiggyAPI] Recovery page returned HTTP ${recNavStatus}; waiting 6s for challenge/cooldown...`);
          await sleep(6000);
        }

        const recoveryData = await evaluateScrape(missingSubs, missingKws, 120000);
        const mergedPages = [...(scrapedData.rawPages || []), ...(recoveryData.rawPages || [])];
        const mergedStatuses = { ...(scrapedData.stats?.statuses || {}) };
        for (const [k, v] of Object.entries(recoveryData.stats?.statuses || {})) {
          mergedStatuses[k] = (mergedStatuses[k] || 0) + v;
        }
        scrapedData = {
          rawPages: mergedPages,
          origin: recoveryData.origin || scrapedData.origin,
          stats: {
            statuses: mergedStatuses,
            empty200: (scrapedData.stats?.empty200 || 0) + (recoveryData.stats?.empty200 || 0),
            empty200Sample: scrapedData.stats?.empty200Sample || recoveryData.stats?.empty200Sample || null,
            lastError: recoveryData.stats?.lastError || scrapedData.stats?.lastError || null,
            failedSubcategories: recoveryData.stats?.failedSubcategories || [],
            failedKeywords: recoveryData.stats?.failedKeywords || [],
            pages: mergedPages.length,
            totalExpected
          }
        };
        logBrowserStats(scrapedData, 'Browser recovery scrape', totalExpected);
      } else if (scrapedData.stats) {
        scrapedData.stats.pages = gotPages;
        scrapedData.stats.totalExpected = totalExpected;
      }
    }

    const resultMap = new Map();
    for (const pageJson of scrapedData.rawPages || []) {
      const meta = pageJson._meta || {};
      const items = parseItemsFromData(pageJson);
      for (const item of items) {
        if (meta.category) item.category = meta.category;
        if (meta.subCategory) item.subCategory = meta.subCategory;
        if (!item.category && meta.dealType) item.category = meta.dealType;
        if (meta.dealType) item.dealType = meta.dealType;
        if (meta.query) item.searchQuery = meta.query;
        if (meta.threshold) item.threshold = meta.threshold;
        if (meta.minDiscount) item.minDiscount = meta.minDiscount;

        const dedupKey = `${item.name}__${item.pack || item.skuId || ''}`;
        const existing = resultMap.get(dedupKey);
        if (!existing || item.discount > existing.discount || (item.discount === existing.discount && item.price < existing.price)) {
          resultMap.set(dedupKey, item);
        }
      }
    }

    const allItems = Array.from(resultMap.values());
    allItems.sort((a, b) => b.discount - a.discount);
    if (scrapedData?.stats) {
      allItems._scrapeStats = scrapedData.stats;
    }
    return allItems;
  } finally {
    await browser.close().catch(() => {});
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch (e) {}
  }
}

// Direct fetch fallback for Noice across all 16 collections
async function fetchNoiceDealsDirect(storeConfig) {
  const { sid, pid, secid } = storeConfig;
  const resultMap = new Map();

  for (let i = 0; i < NOICE_SUB_COLLECTIONS.length; i++) {
    const coll = NOICE_SUB_COLLECTIONS[i];
    let offset = 0;
    let keepPaging = true;
    let pageCount = 0;

    while (keepPaging && pageCount < 2) {
      pageCount++;
      const url = `https://instamart.in/api/instamart/collection/items?collectionId=${coll.id}&isMonetised=true&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&offset=${offset}&serviceLine=INSTAMART`;
      const json = await apiRequestSafe(url, 'GET');
      if (!json?.data) break;

      const pageItems = parseItemsFromData(json);
      for (const item of pageItems) {
        item.category = 'The NOICE Store';
        item.subCategory = coll.name;
        item.dealType = 'noice';
        const dedupKey = `${item.name}__${item.pack || item.skuId || ''}`;
        const existing = resultMap.get(dedupKey);
        if (!existing || item.discount > existing.discount || (item.discount === existing.discount && item.price < existing.price)) {
          resultMap.set(dedupKey, item);
        }
      }

      const nextOffset = json.data?.pageOffset?.nextOffset;
      if (nextOffset !== null && nextOffset !== undefined && nextOffset !== '' && Number(nextOffset) > offset) {
        offset = Number(nextOffset);
        await sleep(250);
      } else {
        keepPaging = false;
      }
    }
    await sleep(200);
  }

  const allItems = Array.from(resultMap.values());
  allItems.sort((a, b) => b.discount - a.discount);
  return allItems;
}

// Fallback direct HTTP API client
async function apiRequestSafe(url, method = 'GET', body = null, retry = 0) {
  const headers = getHeaders();
  try {
    const opts = { method, headers };
    if (body) opts.body = JSON.stringify(body);

    const res = await fetch(url, opts);
    let json = null;
    try { json = await res.json(); } catch (e) {}

    const isCloudfrontRateLimited =
      Boolean(res.headers?.get('x-rate-limit')) ||
      (res.headers?.get('x-cache') || '').includes('Error') ||
      (res.status === 200 && res.headers?.get('content-length') === '0');

    const isRateLimited =
      res.status === 429 ||
      res.status === 403 ||
      json?.statusCode === 429 ||
      json?.statusCode === 403 ||
      isCloudfrontRateLimited;

    if (isRateLimited) {
      if (isCloudfrontRateLimited) {
        // CloudFront 0-byte response or WAF challenge requires valid cookie / browser session
        console.warn('[SwiggyAPI] CloudFront challenge detected (0-byte response). Skipping retry.');
        return null;
      }
      if (retry >= 1) return null;
      const waitSec = 3 + Math.floor(Math.random() * 3);
      console.warn(`[SwiggyAPI] Rate-limited (retry ${retry + 1}/1). Waiting ${waitSec}s...`);
      await sleep(waitSec * 1000);
      return apiRequestSafe(url, method, body, retry + 1);
    }

    if (res.status === 200 && json && json.data) {
      return json;
    }
    return null;
  } catch (e) {
    console.warn(`[SwiggyAPI] Network fetch error (${method} ${url}):`, e.message);
    return null;
  }
}

// Main exported functions
async function fetchNoiceDeals(storeConfig) {
  if (process.env.USE_BROWSER !== 'false' && findBrowserExecutable()) {
    try {
      return await scrapeWithBrowser('noice', storeConfig);
    } catch (err) {
      console.warn('[SwiggyAPI] Browser scrape for NOICE failed, falling back to direct fetch…', err.message);
    }
  }
  return fetchNoiceDealsDirect(storeConfig);
}

async function fetchWednesdayBazaarDeals(storeConfig) {
  if (process.env.USE_BROWSER !== 'false' && findBrowserExecutable()) {
    try {
      return await scrapeWithBrowser('bazaar', storeConfig);
    } catch (err) {
      console.warn('[SwiggyAPI] Browser scrape for Bazaar failed:', err.message);
    }
  }
  return [];
}

async function fetchCategoryDeals(catKey, storeConfig, onProgress = null) {
  const catObj = INSTAMART_CATEGORIES[catKey];
  if (!catObj) throw new Error(`Unknown category key: ${catKey}`);

  if (process.env.USE_BROWSER !== 'false' && findBrowserExecutable()) {
    return await scrapeWithBrowser('category', storeConfig, {
      categoryObj: catObj,
      onProgress
    });
  }
  return [];
}

// Direct fetch fallback for keywords
async function fetchKeywordDealsDirect(storeConfig, keywordItems) {
  const { sid, pid, secid } = storeConfig;
  const resultMap = new Map();

  for (const item of keywordItems) {
    let offset = 0;
    let keepPaging = true;
    let pageCount = 0;

    while (keepPaging && pageCount < 2) {
      pageCount++;
      const searchUrl = `https://instamart.in/api/instamart/search/v2?offset=${offset / 32}&ageConsent=false&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}`;
      const searchBody = {
        facets: [],
        sortAttribute: 'discountPercentHighToLow',
        query: item.query,
        search_results_offset: String(offset),
        page_type: 'INSTAMART_SEARCH_PAGE'
      };

      const json = await apiRequestSafe(searchUrl, 'POST', searchBody);
      if (!json?.data) break;

      const pageItems = parseItemsFromData(json);
      if (!pageItems.length) break;

      let maxDisc = 0;
      for (const pi of pageItems) {
        if (pi.discount > maxDisc) maxDisc = pi.discount;
        pi.dealType = item.type;
        pi.searchQuery = item.query;
        pi.threshold = item.threshold;

        const dedupKey = `${pi.name}__${pi.pack || pi.skuId || ''}`;
        const existing = resultMap.get(dedupKey);
        if (!existing || pi.discount > existing.discount || (pi.discount === existing.discount && pi.price < existing.price)) {
          resultMap.set(dedupKey, pi);
        }
      }

      if (maxDisc < item.threshold) {
        keepPaging = false;
      } else {
        offset += 32;
        await sleep(350);
      }
    }
    await sleep(350);
  }

  const allItems = Array.from(resultMap.values());
  allItems.sort((a, b) => b.discount - a.discount);
  return allItems;
}

async function fetchKeywordDeals(storeConfig, options = {}) {
  const cfg = require('../config.json');
  const catConfig = options.categories || cfg.campaigns?.keywordHunter?.categories || {};
  const thresholds = options.thresholds || cfg.campaigns?.keywordHunter?.thresholds || { essentials: 65, nonEssentials: 75 };

  const essentials = (catConfig.essentials || []).map((q) => ({ query: q, type: 'essential', threshold: thresholds.essentials }));
  const nonEssentials = (catConfig.nonEssentials || []).map((q) => ({ query: q, type: 'nonEssential', threshold: thresholds.nonEssentials }));
  const allKeywords = [...essentials, ...nonEssentials];

  const totalChunks = options.totalChunks || 1;
  const chunkIndex = options.chunkIndex || 0;

  const keywordItems = allKeywords.filter((_, idx) => idx % totalChunks === chunkIndex);

  console.log(`[SwiggyAPI] Running Keyword Deal Hunter for ${keywordItems.length}/${allKeywords.length} queries (Chunk ${chunkIndex + 1}/${totalChunks})`);

  if (process.env.USE_BROWSER !== 'false' && findBrowserExecutable()) {
    try {
      return await scrapeWithBrowser('keywords', storeConfig, {
        keywordItems,
        onProgress: options.onProgress
      });
    } catch (err) {
      console.warn('[SwiggyAPI] Browser scrape for keywords failed, falling back to direct fetch…', err.message);
    }
  }

  return fetchKeywordDealsDirect(storeConfig, keywordItems);
}

async function fetchEssentialAisleDealsDirect(storeConfig, options = {}) {
  const cfg = require('../config.json');
  const subcategories = options.subcategories || cfg.campaigns?.essentials?.subcategories || cfg.campaigns?.essentialAisles?.subcategories || [];
  const campaignName = options.campaignName || 'Aisles';
  const dealType = options.dealType || 'essential';
  const { sid, pid, secid } = storeConfig;
  const resultMap = new Map();

  if (!sid) {
    console.error('[SwiggyAPI] Aborting: Store ID is missing or empty! Cannot query catalog.');
    return [];
  }

  console.log(`[SwiggyAPI] Scanning ${subcategories.length} ${campaignName} for Store ${sid}...`);

  let consecutiveBlocks = 0;
  for (let i = 0; i < subcategories.length; i++) {
    const item = subcategories[i];
    const filterUrl = `https://instamart.in/api/instamart/category-listing/filter/v2?storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}&pageNo=0&offset=0&page_name=category_listing_filter`;
    const body = {
      categoryName: item.category,
      filterName: item.name,
      filterId: item.id,
      taxonomyType: item.taxonomyType || 'taxonomy 5',
      items_offset: '0',
      facets: [],
      sortAttribute: 'discountPercentHighToLow'
    };

    const json = await apiRequestSafe(filterUrl, 'POST', body);
    if (json?.data) {
      consecutiveBlocks = 0;
      const items = parseItemsFromData(json);
      for (const it of items) {
        it.category = item.category;
        it.subCategory = item.name;
        it.dealType = dealType;
        if (item.minDiscount || item.threshold) {
          it.minDiscount = item.minDiscount || item.threshold;
          it.threshold = it.minDiscount;
        }

        const dedupKey = `${it.name}__${it.pack || it.skuId || ''}`;
        const existing = resultMap.get(dedupKey);
        if (!existing || it.discount > existing.discount || (it.discount === existing.discount && it.price < existing.price)) {
          resultMap.set(dedupKey, it);
        }
      }
    } else {
      consecutiveBlocks++;
      if (consecutiveBlocks >= 4) {
        console.warn(`[SwiggyAPI] CloudFront WAF challenge active (4 consecutive blocked requests). Halting scan to prevent IP block.`);
        break;
      }
    }
    await sleep(350);
  }

  const searchKeywords = options.searchKeywords || [];
  if (searchKeywords.length > 0) {
    console.log(`[SwiggyAPI] Searching ${searchKeywords.length} keywords for ${campaignName}...`);
    for (const kw of searchKeywords) {
      const queryStr = typeof kw === 'string' ? kw : kw.query;
      const kwThreshold = typeof kw === 'object' ? (kw.minDiscount || kw.threshold) : null;
      let facets = [];
      if (typeof kw === 'object' && kw !== null) {
        if (Array.isArray(kw.facets)) {
          facets = kw.facets;
        } else if (Array.isArray(kw.types) && kw.types.length > 0) {
          facets = [{ id: 'type', facet_info: kw.types.map((t) => ({ value: t })) }];
        }
      }
      const searchUrl = `https://instamart.in/api/instamart/search/v2?offset=0&ageConsent=false&voiceSearchTrackingId=&storeId=${sid}&primaryStoreId=${pid}&secondaryStoreId=${secid}`;
      const searchBody = {
        facets,
        sortAttribute: 'discountPercentHighToLow',
        query: queryStr,
        search_results_offset: '0',
        page_type: 'INSTAMART_SEARCH_PAGE',
        is_pre_search_tag: false
      };

      const json = await apiRequestSafe(searchUrl, 'POST', searchBody);
      if (json?.data) {
        const items = parseItemsFromData(json);
        for (const it of items) {
          it.dealType = dealType;
          if (kwThreshold) {
            it.threshold = kwThreshold;
            it.minDiscount = kwThreshold;
          }
          it.searchQuery = queryStr;
          const dedupKey = `${it.name}__${it.pack || it.skuId || ''}`;
          const existing = resultMap.get(dedupKey);
          if (!existing || it.discount > existing.discount || (it.discount === existing.discount && it.price < existing.price)) {
            resultMap.set(dedupKey, it);
          }
        }
      }
      await sleep(250);
    }
  }

  const allItems = Array.from(resultMap.values());
  allItems.sort((a, b) => b.discount - a.discount);
  console.log(`[SwiggyAPI] Scraped ${allItems.length} unique items across ${subcategories.length} ${campaignName} and ${searchKeywords.length} keywords.`);
  return allItems;
}

async function fetchEssentialAisleDeals(storeConfig, options = {}) {
  const cfg = require('../config.json');
  const subcategories = options.subcategories || cfg.campaigns?.essentials?.subcategories || cfg.campaigns?.essentialAisles?.subcategories || [];
  const searchKeywords = options.searchKeywords || [];
  const campaignName = options.campaignName || 'Aisles';
  const dealType = options.dealType || 'essential';
  const canUseBrowser = process.env.USE_BROWSER !== 'false' && Boolean(findBrowserExecutable());

  // Strategy 1: Try ultra-fast Direct HTTP fetch first (runs in ~15-20s if cookie or IP is clean)
  if (process.env.USE_BROWSER !== 'true') {
    const directItems = await fetchEssentialAisleDealsDirect(storeConfig, options);
    if (directItems && directItems.length > 0) {
      return directItems;
    }
    // If direct fetch returned 0 items due to CloudFront WAF challenge and a browser is available, fallback to browser
    if (canUseBrowser) {
      console.warn(`[SwiggyAPI] Direct HTTP fetch yielded 0 items (CloudFront WAF challenge). Automatically falling back to headless browser…`);
    } else {
      return directItems;
    }
  }

  // Strategy 2: Headless Browser scraping (solves CloudFront WAF challenges automatically)
  if (canUseBrowser) {
    try {
      console.log(`[SwiggyAPI] Scraping ${subcategories.length} aisles & ${searchKeywords.length} keywords for ${campaignName} via Browser...`);
      return await scrapeWithBrowser('aisles', storeConfig, {
        subcategories,
        searchKeywords,
        dealType,
        campaignName
      });
    } catch (err) {
      console.error(`[SwiggyAPI] Browser scrape for ${campaignName} failed:`, err.message);
    }
  }

  return [];
}

module.exports = {
  INSTAMART_CATEGORIES,
  apiRequestSafe,
  fetchNoiceDeals,
  fetchWednesdayBazaarDeals,
  fetchCategoryDeals,
  fetchKeywordDeals,
  fetchEssentialAisleDeals
};
