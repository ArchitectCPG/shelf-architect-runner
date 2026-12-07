// Shelf Architect runner: drives Bright Data's Scraping Browser (remote Chromium over CDP) through a
// per-banner RECIPE (blocks/<block>.json) to walk one block: set a store, search a neighborhood, capture houses.
// Usage: node src/pull.mjs blocks/<block>.json
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const blockFile = process.argv[2];
if (!blockFile) { console.error("usage: node src/pull.mjs blocks/<block>.json"); process.exit(2); }
const block = JSON.parse(fs.readFileSync(blockFile, "utf8"));
const vars = { store_zip: block.store_zip || "", term: block.term || block.search_term || block.neighborhood || "", ...(block.vars || {}) };
const sub = (s) => String(s).replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");


// ---- API lane: Bright Data prebuilt scrapers (dataset trigger), no browser ----
if (block.api_call) { // generic Bright Data API call(s): [{method, path, body?}]
  const tok = process.env.BRD_API_TOKEN; if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const dir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(dir, { recursive: true }); const res = [];
  for (const c of block.api_call) { const r = await fetch("https://api.brightdata.com/" + c.path, { method: c.method || "GET", headers: { Authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: c.body ? JSON.stringify(c.body) : undefined }); const t = await r.text(); res.push({ method: c.method, path: c.path, status: r.status, body: t.slice(0, 20000) }); console.log(c.method, c.path, r.status); }
  fs.writeFileSync(path.join(dir, new Date().toISOString().slice(0, 10) + ".json"), JSON.stringify(res)); process.exit(0);
}
if (block.kroger_api) { // Kroger Developer API: client_credentials -> locations near zip -> products at that location
  const id = process.env.KROGER_CLIENT_ID, sec = process.env.KROGER_CLIENT_SECRET; if (!id || !sec) { console.error("missing KROGER_CLIENT_ID/SECRET"); process.exit(2); }
  const k = block.kroger_api; const day = new Date().toISOString().slice(0, 10);
  const outDir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(outDir, { recursive: true });
  const o = { block_id: block.block_id, retailer: block.retailer, zip: block.zip || null, neighborhood: block.neighborhood, pulled_at: new Date().toISOString(), runner: "github-actions+kroger-api", store_requested_zip: block.store_zip, store_set: null, houses: [], steps: [], error: null };
  const lg = m => { o.steps.push(`${new Date().toISOString().slice(11, 19)} ${m}`); console.log(m); };
  try {
    const tok = await (await fetch("https://api.kroger.com/v1/connect/oauth2/token", { method: "POST", headers: { Authorization: "Basic " + Buffer.from(`${id}:${sec}`).toString("base64"), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials&scope=product.compact" })).json();
    if (!tok.access_token) throw new Error("token: " + JSON.stringify(tok).slice(0, 200));
    const H = { Authorization: `Bearer ${tok.access_token}` };
    const wantRx = new RegExp((k.chain || "").replace(/[^a-z]/gi, ".?"), "i");
    const locs = await (await fetch(`https://api.kroger.com/v1/locations?filter.zipCode.near=${block.store_zip}&filter.radiusInMiles=40&filter.limit=50`, { headers: H })).json();
    const all0 = locs.data || []; lg(`locations near ${block.store_zip}: ${all0.length} chains=${[...new Set(all0.map(l => l.chain))].join("|")}`);
    const loc = all0.find(l => wantRx.test(l.chain || "") || wantRx.test(l.name || "")); if (!loc) throw new Error("no location for " + k.chain + ": chains=" + [...new Set(all0.map(l => l.chain))].join("|") + " " + JSON.stringify(locs).slice(0, 200));
    o.store_set = `${loc.chain} ${loc.name} (${loc.locationId}) ${loc.address?.addressLine1 || ""} ${loc.address?.city || ""} ${loc.address?.zipCode || ""}`.trim(); lg(`store ${o.store_set}`);
    const term = encodeURIComponent(block.term); let all = [];
    for (let start = 0; start < (k.max || 150); start += 50) {
      const r = await (await fetch(`https://api.kroger.com/v1/products?filter.term=${term}&filter.locationId=${loc.locationId}&filter.limit=50&filter.start=${start}`, { headers: H })).json();
      const items = r.data || []; all = all.concat(items); lg(`products start=${start}: ${items.length}`); if (items.length < 50) break;
    }
    o.houses = all.map(p => { const it = (p.items || [])[0] || {}; const pr = it.price || {}; return { name: p.description, brand: p.brand || null, upc: p.upc, product_id: p.productId, size: it.size || null, price: pr.promo && pr.promo > 0 ? `$${pr.promo}` : (pr.regular != null ? `$${pr.regular}` : null), regular_price: pr.regular ?? null, promo_price: pr.promo ?? null, availability: it.fulfillment ? Object.entries(it.fulfillment).filter(([, v]) => v).map(([k2]) => k2).join(",") : null, stock: it.inventory?.stockLevel || null, categories: p.categories || [], img: (p.images || []).find(i => i.perspective === "front")?.sizes?.find(s2 => s2.size === "medium")?.url || null, link: p.productPageURI ? "https://www.kroger.com" + p.productPageURI : null }; });
    lg(`extracted ${o.houses.length} houses`);
  } catch (e) { o.error = String(e).slice(0, 400); lg(`ERROR ${o.error}`); }
  fs.writeFileSync(path.join(outDir, `${day}.json`), JSON.stringify(o, null, 1));
  console.log(`\nRESULT block=${o.block_id} store=${o.store_set} houses=${o.houses.length} error=${o.error}`); process.exit(o.error ? 1 : 0);
}
if (block.aldi_au) { // ALDI AU product-search JSON via Web Unlocker (country au); terms and/or category ids, compacted rows echoed as ALROW
  const tok = process.env.BRD_API_TOKEN; if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const a = block.aldi_au; const day = new Date().toISOString().slice(0, 10);
  const dir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(dir, { recursive: true });
  const base = "https://api.aldi.com.au/v3/product-search?currency=AUD&serviceType=walk-in&limit=60";
  const queries = [...(a.terms || []).map(t => ({ q: t, url: `${base}&q=${encodeURIComponent(t)}` })), ...(a.categories || []).map(c => ({ q: "cat:" + c, url: `${base}&categoryTree=${c}` }))];
  const rows = [], seen = new Set();
  for (const qq of queries) for (let offset = 0; offset < (a.max || 180); offset += 60) {
    let j = null;
    for (let tr = 0; tr < 3 && !j; tr++) { try { const r = await fetch("https://api.brightdata.com/request", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ zone: "mcp_unlocker", url: qq.url + "&offset=" + offset, format: "raw", country: "au" }) }); const t = await r.text(); j = JSON.parse(t); } catch (e) { console.log("aldi retry", qq.q, String(e).slice(0, 120)); } }
    if (!j || !j.data) { console.log("aldi fail", qq.q, offset); break; }
    for (const p of j.data) { const row = { sku: p.sku, brand: p.brandName, name: p.name, size: p.sellingSize, price: p.price && p.price.amount / 100, was_price: p.price && p.price.wasPriceDisplay, cup: p.price && p.price.comparisonDisplay, cup_cents: p.price && p.price.comparison, on_sale: p.onSaleDateDisplay, categories: (p.categories || []).map(c => c.name).join(" > "), slug: p.urlSlugText, term: qq.q };
      if (seen.has(p.sku)) continue; seen.add(p.sku); rows.push(row); console.log("ALROW\t" + JSON.stringify(row)); }
    const tot = j.meta && j.meta.pagination && j.meta.pagination.totalCount || 0; console.log("aldi", qq.q, offset, j.data.length, "of", tot);
    if (offset + 60 >= tot) break;
  }
  fs.writeFileSync(path.join(dir, day + ".json"), JSON.stringify({ block_id: block.block_id, pulled_at: new Date().toISOString(), rows })); process.exit(0);
}
if (block.woolworths_au) { // Woolworths AU search JSON via Web Unlocker (country au), compacted to the fields we land
  const tok = process.env.BRD_API_TOKEN; if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const w = block.woolworths_au; const day = new Date().toISOString().slice(0, 10);
  const dir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(dir, { recursive: true });
  const out = { block_id: block.block_id, retailer: block.retailer, pulled_at: new Date().toISOString(), runner: "github-actions+unlocker-au", searches: {} };
  for (const term of w.terms) {
    const url = `https://www.woolworths.com.au/apis/ui/Search/products?searchTerm=${encodeURIComponent(term)}&pageSize=${w.page_size || 36}&pageNumber=1&sortType=TraderRelevance`;
    let rec = { status: null, error: null, store: null, total: null, houses: [] };
    for (let attempt = 0; attempt < 3 && !rec.houses.length; attempt++) {
      try {
        const r = await fetch("https://api.brightdata.com/request", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ zone: w.zone || "mcp_unlocker", url, format: "raw", country: "au" }) });
        rec.status = r.status; const t = await r.text(); const j = JSON.parse(t); rec.total = j.SearchResultsCount ?? null;
        for (const g of (j.Products || [])) for (const p of (g.Products || [])) {
          const a = p.AdditionalAttributes || {}; rec.store = rec.store || p.FulfilmentStoreId || null;
          rec.houses.push({ stockcode: p.Stockcode, brand: p.Brand, name: p.DisplayName, size: p.PackageSize, price: p.Price, was_price: p.WasPrice, instore_price: p.InstorePrice, on_special: p.IsOnSpecial, half_price: p.IsHalfPrice, cup_price: p.CupPrice, cup_measure: p.CupMeasure, instore_cup_price: p.InstoreCupPrice, ranged: p.IsRanged, in_stock: p.IsInStock, marketplace: p.IsMarketProduct, sponsored: p.IsSponsoredAd, barcode: p.Barcode, category: a.sapcategoryname || null, subcategory: a.sapsubcategoryname || null, segment: a.sapsegmentname || null, pies_category: a.piescategorynamesjson || null });
        }
      } catch (e) { rec.error = String(e).slice(0, 300); }
    }
    for (const h of rec.houses) console.log("WWROW\t" + JSON.stringify({ t: term, ...h, pies_category: undefined, barcode: undefined }));
    console.log(`woolworths "${term}": status=${rec.status} houses=${rec.houses.length} store=${rec.store} err=${rec.error}`);
    out.searches[term] = rec;
  }
  fs.writeFileSync(path.join(dir, `${day}.json`), JSON.stringify(out, null, 1)); process.exit(0);
}
if (block.api_unlock) { // Bright Data Web Unlocker: fetch a URL through the unlocker zone (no browser), save body
  const tok = process.env.BRD_API_TOKEN; if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const u = block.api_unlock; const dir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(dir, { recursive: true }); const res = {};
  for (const url of u.urls) { const r = await fetch("https://api.brightdata.com/request", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ zone: u.zone || "mcp_unlocker", url: url.replace("{{term}}", encodeURIComponent(block.term || "")), format: "raw", country: "us" }) }); const t = await r.text(); res[url] = { status: r.status, len: t.length, body: t.slice(0, 120000) }; console.log("unlock", r.status, t.length, url); }
  fs.writeFileSync(path.join(dir, new Date().toISOString().slice(0, 10) + ".json"), JSON.stringify(res)); process.exit(0);
}
if (block.api_get) {
  const tok = process.env.BRD_API_TOKEN; if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const res = {}; for (const pth of block.api_get) { const r = await fetch("https://api.brightdata.com/" + pth, { headers: { Authorization: `Bearer ${tok}` } }); res[pth] = { status: r.status, body: (await r.text()).slice(0, 60000) }; }
  const dir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, new Date().toISOString().slice(0,10) + ".json"), JSON.stringify(res)); console.log("api_get done"); process.exit(0);
}
if (block.api_list) {
  const tok = process.env.BRD_API_TOKEN; if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const r = await fetch("https://api.brightdata.com/datasets/list", { headers: { Authorization: `Bearer ${tok}` } });
  const txt = await r.text(); const dir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_")); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, new Date().toISOString().slice(0,10) + ".json"), JSON.stringify({ status: r.status, body: txt.slice(0, 900000) }));
  console.log("api_list status", r.status, txt.length); process.exit(r.ok ? 0 : 1);
}
if (block.api) {
  const tok = process.env.BRD_API_TOKEN;
  if (!tok) { console.error("missing BRD_API_TOKEN"); process.exit(2); }
  const stamp2 = new Date().toISOString(); const day2 = stamp2.slice(0, 10);
  // Amazon lane: same dataset mechanics, but the output lives under data/amazon/ and is NEVER
  // read by client_report / mapper / landing (retail stays separate; see tools/amazon_report.py).
  const isAmazon = !!block.api.amazon;
  const outDir2 = path.join("data", isAmazon ? "amazon" : block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_"));
  fs.mkdirSync(outDir2, { recursive: true });
  const o = { block_id: block.block_id, retailer: block.retailer, zip: block.zip || null,
    neighborhood: block.neighborhood || null, pulled_at: stamp2, runner: "github-actions+brightdata-dataset-api" + (isAmazon ? "+amazon" : ""),
    channel: isAmazon ? "amazon" : "retail", temperature: block.temperature || null,
    store_requested_zip: block.store_zip || null, store_set: null, houses: [], steps: [], error: null };
  const lg = (m) => { console.log(m); o.steps.push(`${new Date().toISOString().slice(11,19)} ${m}`); };
  try {
    const a = block.api;
    if (a.fallback_only) throw new Error("primary skipped (fallback_only)");
    const input = JSON.parse(sub(JSON.stringify(a.input)));
    const qs = new URLSearchParams({ dataset_id: a.dataset_id, include_errors: "true",
      type: "discover_new", discover_by: a.discover_by, limit_per_input: String(a.limit || 48) });
    const trig = await fetch(`https://api.brightdata.com/datasets/v3/trigger?${qs}`, {
      method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify([input]) });
    const tj = await trig.json();
    if (!tj.snapshot_id) throw new Error(`trigger failed: ${JSON.stringify(tj).slice(0,300)}`);
    lg(`snapshot ${tj.snapshot_id}`);
    let recs = null;
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 20000));
      const pr = await fetch(`https://api.brightdata.com/datasets/v3/progress/${tj.snapshot_id}`, { headers: { Authorization: `Bearer ${tok}` } });
      const pj = await pr.json();
      if (i % 3 === 0) lg(`poll ${i}: ${pj.status}`);
      if (pj.status === "ready") {
        const dl = await fetch(`https://api.brightdata.com/datasets/v3/snapshot/${tj.snapshot_id}?format=json`, { headers: { Authorization: `Bearer ${tok}` } });
        recs = await dl.json(); break;
      }
      if (pj.status === "failed") throw new Error(`snapshot failed: ${JSON.stringify(pj).slice(0,300)}`);
    }
    if (!recs) throw new Error("timed out waiting for snapshot (30 min)");
    if (!Array.isArray(recs)) throw new Error(`unexpected snapshot shape: ${JSON.stringify(recs).slice(0,200)}`);
    o.houses = recs.filter(r => !r.error).map(r => ({
      name: r.title || r.product_name || r.name || null,
      brand: r.product_brand || r.brand || null,
      price: (r.final_price ?? r.price) != null ? `$${r.final_price ?? r.price}` : null,
      size: r.unit || r.size || "",
      img: r.image_url || (Array.isArray(r.images) ? r.images[0] : null) || null,
      link: r.url || null,
      upc: r.item_number || r.upc || null,
      availability: r.availability || r.availability_text || null,
      initial_price: r.initial_price ?? null, rating: r.rating ?? null, reviews: r.reviews_count ?? null,
      ...(isAmazon ? {
        asin: r.asin || null, parent_asin: r.parent_asin || null,
        bought_past_month: r.bought_past_month ?? null, bought_past_month_text: r.bought_past_month_text || null,
        bs_rank: r.bs_rank ?? null, bs_category: r.bs_category || null,
        root_bs_rank: r.root_bs_rank ?? null, root_bs_category: r.root_bs_category || null,
        sponsored: !!(r.sponsored || r.sponsered), badge: r.badge || null, amazon_choice: !!r.amazon_choice,
        prime: r.amazon_prime ?? null, seller: r.buybox_seller || r.seller_name || null,
        number_of_sellers: r.number_of_sellers ?? null, coupon: r.coupon || null,
        item_weight: r.item_weight || null, product_dimensions: r.product_dimensions || null,
        date_first_available: r.date_first_available || null, is_available: r.is_available ?? null,
        prices_breakdown: r.prices_breakdown || null,
        ships_from: r.ships_from || null, seller_url: r.seller_url || null, brand_store_url: r.brand_url || r.brand_store_url || null, delivery: r.delivery || null, // passthrough only if the dataset returns them; not seen in the 2026-10-18 Pura run
      } : {}),
    })).filter(h => h.name && h.price);
    const errs = recs.filter(r => r.error); if (errs.length) lg(`${errs.length} errored inputs: ${String(errs[0].error).slice(0,120)}`);
    const sid = recs.find(r => r.store_id)?.store_id;
    o.store_set = isAmazon ? `Amazon.com national${block.store_zip ? ` (delivery zip ${block.store_zip})` : ""} (dataset ${a.dataset_id})`
      : `API zip ${block.store_zip}${sid ? ` store_id ${sid}` : ""} (dataset ${a.dataset_id})`;
    lg(`extracted ${o.houses.length} houses from ${recs.length} records`);
    o.api_records = recs.length; o.api_errored = errs.length; o.api_first_error = errs.length ? String(errs[0].error).slice(0, 160) : null;
    if (!isAmazon) o.price_basis = "store";
  } catch (e) { o.error = String(e).slice(0, 500); lg(`ERROR ${o.error}`); }
  // Walmart fallback (2026-11-13): the zip dataset dies on Walmart's store chooser on bad days and
  // returns 0 to 1 rows with no error. Under the floor, read the search page through the Web Unlocker
  // and take the items from __NEXT_DATA__. Price basis is walmart.com default store, not the pinned store.
  const fb = block.api.fallback_unlock || (block.retailer === "walmart" && !isAmazon ? { url: "https://www.walmart.com/search?q={{term}}", pages: 2, floor: 10 } : null);
  if (fb && o.houses.length < (fb.floor ?? 10)) {
    const primary = { houses: o.houses.length, error: o.error, first_error: o.api_first_error || null };
    try {
      const seen = new Map(); let storeId = null;
      for (let pg = 1; pg <= (fb.pages || 1); pg++) {
        const url = fb.url.replace("{{term}}", encodeURIComponent(block.term || "")) + (pg > 1 ? `&page=${pg}` : "");
        let html = "";
        for (let t = 0; t < 2 && !/__NEXT_DATA__/.test(html); t++) {
          const r = await fetch("https://api.brightdata.com/request", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "content-type": "application/json" },
            body: JSON.stringify({ zone: fb.zone || "mcp_unlocker", url, format: "raw", country: "us" }) });
          html = await r.text(); lg(`fallback unlock p${pg} try ${t + 1}: ${r.status} ${html.length} bytes`);
        }
        const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
        if (!m) { lg(`fallback p${pg}: no __NEXT_DATA__`); break; }
        const nd = JSON.parse(m[1]); const before = seen.size;
        const walk = (x) => { if (!x || typeof x !== "object") return; if (Array.isArray(x)) { x.forEach(walk); return; }
          if (x.usItemId && x.name && !seen.has(x.usItemId)) {
            const line = x.priceInfo?.linePrice || x.priceInfo?.itemPrice || null;
            const num = (typeof x.price === "number" && x.price > 0) ? x.price : (line && /\$\s*([\d,.]+)/.test(line) ? Number(RegExp.$1.replace(/,/g, "")) : null);
            if (num) seen.set(x.usItemId, { name: x.name, brand: x.brand || null, price: `$${num}`, size: x.priceInfo?.unitPrice || "",
              img: x.image || x.imageInfo?.thumbnailUrl || null,
              link: x.canonicalUrl ? (x.canonicalUrl.startsWith("http") ? x.canonicalUrl : "https://www.walmart.com" + x.canonicalUrl) : null,
              upc: null, item_id: x.usItemId, availability: x.availabilityStatusV2?.display || x.availabilityStatusDisplayValue || (x.isOutOfStock ? "Out of stock" : null),
              initial_price: x.priceInfo?.wasPrice || null, rating: x.averageRating ?? null, reviews: x.numberOfReviews ?? null,
              seller: x.sellerName || null, sponsored: !!x.isSponsoredFlag });
          }
          if (!storeId && (typeof x.storeId === "string" || typeof x.storeId === "number") && /^\d{2,5}$/.test(String(x.storeId))) storeId = String(x.storeId);
          for (const k in x) walk(x[k]); };
        walk(nd); lg(`fallback p${pg}: ${seen.size - before} new items`);
        if (seen.size - before === 0) break;
      }
      const lim = block.api.limit || 48; const all = [...seen.values()].filter(h => !h.sponsored); // Walmart-sold first: marketplace sellers are not the shelf
      const wm = all.filter(h => h.seller === "Walmart.com"); const mk = all.filter(h => h.seller !== "Walmart.com");
      // marketplace sellers list cases and multipacks at off-shelf prices: keep them only when Walmart-sold alone is under the floor
      const fh = (wm.length >= (fb.floor ?? 10) ? wm : [...wm, ...mk]).slice(0, lim);
      if (fh.length > o.houses.length) {
        o.houses = fh; o.error = null; o.fallback = { lane: "unlocker_search", primary, walmart_sold: wm.length, marketplace_seen: mk.length, marketplace_kept: fh.filter(h => h.seller !== "Walmart.com").length }; o.price_basis = "online_default_store";
        o.store_set = `walmart.com search, default store${storeId ? ` ${storeId}` : ""} (store pin failed; requested zip ${block.store_zip})`;
        lg(`fallback kept ${fh.length} houses`);
      } else lg(`fallback found ${fh.length}, keeping primary`);
    } catch (e) { lg(`fallback ERROR ${String(e).slice(0, 200)}`); }
    if (!o.error && o.houses.length < (fb.floor ?? 10)) o.error = `thin: ${o.houses.length} houses after fallback (dataset: ${primary.first_error || primary.error || "0 records"})`;
  }
  fs.writeFileSync(path.join(outDir2, `${day2}.json`), JSON.stringify(o, null, 2));
  console.log(`\nRESULT block=${o.block_id} store=${o.store_set} houses=${o.houses.length} error=${o.error}`);
  process.exit(o.error ? 1 : 0);
}

if (block.image_grab) { // Pack image capture for the shelf test: open each public image URL in the Scraping Browser, downscale on a canvas, echo a small JPEG data URL as IMGROW.
  const g = block.image_grab; const bu = process.env.BRD_BROWSER_USER, bp = process.env.BRD_BROWSER_PASSWORD;
  if (!bu || !bp) { console.error("missing BRD_BROWSER_USER / BRD_BROWSER_PASSWORD"); process.exit(2); }
  const br = await chromium.connectOverCDP(`wss://${bu}-country-${g.country || "au"}:${bp}@brd.superproxy.io:9222`, { timeout: 120000 });
  const pg = await br.newPage(); let ok = 0;
  for (const it of g.items) {
    try {
      await pg.goto(it.url, { waitUntil: "load", timeout: 90000 });
      const data = await pg.evaluate(([w, q]) => { const im = document.images[0]; if (!im || !im.naturalWidth) return null; const sc = Math.min(1, w / im.naturalWidth); const c = document.createElement("canvas"); c.width = Math.round(im.naturalWidth * sc); c.height = Math.round(im.naturalHeight * sc); const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height); return c.toDataURL("image/jpeg", q); }, [g.width || 320, g.quality || 0.72]);
      if (data) { ok++; console.log("IMGROW\t" + JSON.stringify({ key: it.key, data })); } else console.log("IMGFAIL\t" + JSON.stringify({ key: it.key, why: "no image on page" }));
    } catch (e) { console.log("IMGFAIL\t" + JSON.stringify({ key: it.key, why: String(e).slice(0, 200) })); }
  }
  console.log("IMGDONE\t" + JSON.stringify({ ok, of: g.items.length }));
  await br.close(); process.exit(0);
}

if (block.woolworths_au_stores) { // Woolworths AU store-pinned read: Scraping Browser session (country au), set a pickup store, then in-page search JSON. Rows echoed as WSROW.
  const w = block.woolworths_au_stores; const bu = process.env.BRD_BROWSER_USER, bp = process.env.BRD_BROWSER_PASSWORD;
  if (!bu || !bp) { console.error("missing BRD_BROWSER_USER / BRD_BROWSER_PASSWORD"); process.exit(2); }
  const br = await chromium.connectOverCDP(`wss://${bu}-country-au:${bp}@brd.superproxy.io:9222`, { timeout: 120000 });
  const pg = await br.newPage();
  await pg.goto("https://www.woolworths.com.au/shop/search/products?searchTerm=mousse", { waitUntil: "domcontentloaded", timeout: 120000 }); await pg.waitForTimeout(6000);
  const call = (method, url, body) => pg.evaluate(async ([m, u, b]) => { try { const r = await fetch(u, { method: m, credentials: "include", headers: { "content-type": "application/json", accept: "application/json" }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, text: await r.text() }; } catch (e) { return { status: -1, text: String(e) }; } }, [method, url, body]);
  if (w.map_endpoints) { const found = await pg.evaluate(async () => { const out = new Set(); const srcs = [...document.querySelectorAll("script[src]")].map(x => x.src).filter(u => u.includes("woolworths")); for (const u of srcs.slice(0, 40)) { try { const t = await (await fetch(u)).text(); for (const m of t.matchAll(/["'`](\/?apis?\/[A-Za-z0-9_\/\-\.\$\{\}]*(?:ulfil|ickup|tore|ddress|ocation)[A-Za-z0-9_\/\-\.\$\{\}\?=&]*)/g)) out.add(m[1]); } catch (e) {} } return [srcs.length, ...out]; }); console.log("WSMAP\t" + JSON.stringify(found).slice(0, 6000)); }
  if (w.probe) for (const [m, u, b] of w.probe) { const r = await call(m, u, b); console.log("WSPROBE\t" + JSON.stringify({ m, u, b, status: r.status, text: r.text.slice(0, 700) })); }
  for (const st of (w.stores || [])) {
    let pin = null;
    for (const [m, u, b] of (w.pin || [])) { const bb = JSON.parse(JSON.stringify(b).replaceAll('"{{store}}"', String(Number(st.store))).replaceAll("{{store}}", String(st.store)).replaceAll("{{postcode}}", String(st.postcode || ""))); const r = await call(m, u.replaceAll("{{store}}", st.store).replaceAll("{{postcode}}", st.postcode || ""), bb); pin = { u, status: r.status, text: r.text.slice(0, 300) }; console.log("WSPIN\t" + JSON.stringify({ store: st.store, ...pin })); }
    if (w.pin_by_postcode && st.postcode) {
      const sr = await call("GET", `/api/v3/ui/fulfilment/stores?postcode=${st.postcode}`); console.log("WSPROBE\t" + JSON.stringify({ store: st.store, u: "fulfilment/stores", status: sr.status, text: sr.text.slice(0, 500) }));
      let sj = null; try { sj = JSON.parse(sr.text); } catch (e) {}
      const s0 = sj && (sj.Stores || sj.stores || sj)[0];
      if (s0) { const aid = s0.AddressId ?? s0.addressId; st.name = s0.Description || s0.Name || st.name; st.pinned_store = s0.FulfilmentStoreId ?? s0.fulfilmentStoreId;
        for (const [m, u, b] of [["POST", "/api/v3/ui/fulfilment", { addressId: aid, fulfilmentMethod: "Pickup" }], ["POST", "/apis/ui/Fulfilment", { addressId: aid, fulfilmentMethod: "Pickup" }]]) { const r = await call(m, u, b); console.log("WSPIN\t" + JSON.stringify({ store: st.store, aid, pinned_store: st.pinned_store, u, status: r.status, text: r.text.slice(0, 300) })); if (r.status === 200) break; } }
    }
    for (const sc of (w.stockcodes || [])) { const r = await call("GET", `/apis/ui/product/detail/${sc}`); let j = null; try { j = JSON.parse(r.text); } catch (e) {} const p = j && (j.Product || j); console.log("WSDET\t" + JSON.stringify(p && p.Stockcode ? { store: st.store, state: st.state, store_name: st.name, fulfil_store: p.FulfilmentStoreId, stockcode: p.Stockcode, name: p.DisplayName, price: p.Price, was_price: p.WasPrice, instore_price: p.InstorePrice, half_price: p.IsHalfPrice, ranged: p.IsRanged, in_stock: p.IsInStock, available: p.IsAvailable, purchasable: p.IsPurchasable } : { store: st.store, stockcode: sc, status: r.status, text: r.text.slice(0, 200) })); }
    for (const term of w.terms) {
      const r = await call("GET", `/apis/ui/Search/products?searchTerm=${encodeURIComponent(term)}&pageSize=36&pageNumber=1&sortType=TraderRelevance`);
      let j = null; try { j = JSON.parse(r.text); } catch (e) { console.log("WSFAIL\t" + JSON.stringify({ store: st.store, term, status: r.status, text: r.text.slice(0, 200) })); continue; }
      let n = 0; for (const g of (j.Products || [])) for (const p of (g.Products || [])) { if (p.IsMarketProduct) continue; if (w.brands && !w.brands.some(b => (p.Brand || p.DisplayName || "").toLowerCase().includes(b) || (p.DisplayName || "").toLowerCase().includes(b))) continue; n++;
        console.log("WSROW\t" + JSON.stringify({ store: st.store, state: st.state, store_name: st.name, term, fulfil_store: p.FulfilmentStoreId, stockcode: p.Stockcode, brand: p.Brand, name: p.DisplayName, size: p.PackageSize, price: p.Price, was_price: p.WasPrice, instore_price: p.InstorePrice, half_price: p.IsHalfPrice, on_special: p.IsOnSpecial, ranged: p.IsRanged, in_stock: p.IsInStock, available: p.IsAvailable, purchasable: p.IsPurchasable, sponsored: p.IsSponsoredAd })); }
      console.log("WSDONE\t" + JSON.stringify({ store: st.store, term, total: j.SearchResultsCount, kept: n }));
    }
  }
  await br.close(); process.exit(0);
}
const baseUser = process.env.BRD_BROWSER_USER;
const pass = process.env.BRD_BROWSER_PASSWORD;
if (!baseUser || !pass) { console.error("missing BRD_BROWSER_USER / BRD_BROWSER_PASSWORD"); process.exit(2); }
const country = (block.country || process.env.BRD_COUNTRY || "us").toLowerCase();
const user = `${baseUser}-country-${country}`;
const wsEndpoint = `wss://${user}:${pass}@brd.superproxy.io:9222`;

const stamp = new Date().toISOString(); const day = stamp.slice(0, 10);
const outDir = path.join("data", block.retailer, block.block_id.replace(/[^a-z0-9@_.-]/gi, "_"));
fs.mkdirSync(outDir, { recursive: true });
const out = { block_id: block.block_id, retailer: block.retailer, zip: block.zip || null, neighborhood: block.neighborhood || block.search_term || null,
  pulled_at: stamp, runner: "github-actions+brightdata-scraping-browser", country, store_requested_zip: block.store_zip || null,
  store_set: null, url_final: null, houses: [], raw_text_chars: 0, steps: [], error: null };
const log = (m) => { console.log(m); out.steps.push(`${new Date().toISOString().slice(11, 19)} ${m}`); };
const rx = (t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

async function firstVisible(locs, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const l of locs) { try { if (await l.first().isVisible()) return l.first(); } catch {} }
    await new Promise(r => setTimeout(r, 300));
  }
  return null;
}
const rxExact = (t) => new RegExp("^\\s*" + t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "i");
// exact: whole-label match on buttons/links first (prevents "Select" matching a "25% off Select ..." promo), then exact text.
const byText = (page, t, exact = true) => exact
  ? [page.getByRole("button", { name: rxExact(t) }), page.getByRole("link", { name: rxExact(t) }), page.getByText(rxExact(t))]
  : [page.getByRole("button", { name: rx(t) }), page.getByRole("link", { name: rx(t) }), page.getByText(rx(t))];

async function runStep(page, step) {
  const kind = Object.keys(step).find(k => !["note", "optional", "timeout"].includes(k));
  const v = step[kind]; const to = step.timeout ?? 8000;
  try {
    switch (kind) {
      case "goto": { for (let a = 1; a <= 4; a++) { try { await page.goto(sub(v), { waitUntil: "domcontentloaded", timeout: 120000 }); break; } catch (e) { if (a === 4 || !/rate limit|bucket_rate|no_peer|502|No Peer/i.test(String(e))) throw e; log(`rate limited, retry ${a}`); await page.waitForTimeout(8000 * a); } } log(`goto ${sub(v)}`); break; }
      case "wait": await page.waitForTimeout(v); break;
      case "dismiss": { // click any of these if visible; never fails
        const l = await firstVisible([].concat(...v.map(t => byText(page, t, false))), Math.min(to, 5000));
        if (l) { await l.click({ timeout: 3000 }).catch(() => {}); log(`dismissed "${(await l.textContent().catch(() => v[0]))?.trim().slice(0, 30)}"`); } else log("dismiss: nothing to close"); break; }
      case "click": { const l = await firstVisible(byText(page, sub(v)), to); if (!l) throw new Error(`click: "${v}" not found`); await l.click(); log(`click "${v}"`); break; }
      case "click_any": { const l = await firstVisible([].concat(...v.map(t => byText(page, sub(t)))), to); if (!l) throw new Error(`click_any: none of ${JSON.stringify(v)}`); await l.click(); log(`click_any -> "${(await l.textContent().catch(() => ""))?.trim().slice(0, 40)}"`); break; }
      case "fill": { // {fill:{placeholder|label|role, value}}
        const cands = []; if (v.placeholder) cands.push(page.getByPlaceholder(rx(v.placeholder))); if (v.label) cands.push(page.getByLabel(rx(v.label)));
        cands.push(page.getByRole(v.role || "textbox")); const l = await firstVisible(cands, to); if (!l) throw new Error("fill: no input found");
        await l.fill(sub(v.value)); log(`fill "${sub(v.value)}"`); if (v.enter !== false) { await l.press("Enter"); log("press Enter"); } break; }
      case "search": { const cands = [page.getByRole("searchbox")]; if (v.placeholder) cands.unshift(page.getByPlaceholder(rx(v.placeholder)));
        cands.push(page.getByRole("textbox", { name: /search/i }), page.locator("input[type=search]"), page.locator("input[name*=search i], input[id*=search i]"));
        const l = await firstVisible(cands, to); if (!l) throw new Error("search: no search box"); await page.keyboard.press("Escape").catch(() => {}); await l.fill(sub(v.term || "{{term}}"), { force: true }); await l.press("Enter"); log(`search "${sub(v.term || "{{term}}")}"`); break; }
      case "scroll": for (let i = 0; i < (v || 3); i++) { await page.mouse.wheel(0, 2500); await page.waitForTimeout(1000); } log(`scrolled x${v || 3}`); break;
      case "dump": { const ctl = await page.evaluate(() => Array.from(document.querySelectorAll("button,a,input,select,textarea,[role=button],[role=combobox],[role=radio],[role=option]")).map(e => ({ tag: e.tagName.toLowerCase(), type: e.getAttribute("type"), name: e.getAttribute("name"), vis: !!(e.offsetWidth || e.offsetHeight), text: (e.innerText || e.value || "").trim().slice(0, 60), aria: e.getAttribute("aria-label"), ph: e.getAttribute("placeholder"), tid: e.getAttribute("data-testid"), id: e.id || null, cls: (e.className && String(e.className).slice(0,50)) || null, href: e.getAttribute("href")?.slice(0, 80) || null })).filter(c => c.text || c.aria || c.ph || c.tag === "input" || c.tag === "textarea").slice(0, 600)); const txt = await page.evaluate(() => { const dlg = document.querySelector("[role=dialog], [aria-modal=true], .modal, [class*=modal i], [class*=flyout i], [class*=drawer i]"); return ("DIALOG: " + ((dlg && dlg.innerText) || "").slice(0, 2500) + "\nBODY: " + document.body.innerText.slice(0, 3500)); }); out.controls = (out.controls || []).concat([{ at: v, text: txt, controls: ctl }]); log(`dump ${v}: ${ctl.length} controls`); break; }
      case "click_re": { const re = new RegExp(v, "i"); const ok = await page.evaluate((src) => { const re = new RegExp(src, "i"); const els = Array.from(document.querySelectorAll("button,a,[role=button]")); const el = els.find(e => re.test((e.innerText || "").trim()) || re.test((e.getAttribute("aria-label") || "").trim())); if (el) { el.click(); return true; } return false; }, v); if (!ok && !step.optional) throw new Error(`click_re no match ${v}`); log(`click_re ${v} ${ok}`); break; }
      case "click_sel": { let last; for (let a = 0; a < 3; a++) { try { await page.click(sub(v), { timeout: 10000 }); log(`click_sel ${v}`); last = null; break; } catch (e) { last = e; await page.waitForTimeout(3000); } } if (last) { if (!step.optional) throw last; log(`click_sel miss ${v}`); } break; }
      case "type_sel": { const l = page.locator(sub(v.sel)).first(); try { await l.waitFor({ state: "visible", timeout: 25000 }); await l.click({ timeout: 10000, force: true }); await l.fill(""); await page.keyboard.type(sub(v.value), { delay: 40 }); if (v.enter !== false) await page.keyboard.press("Enter"); log(`type_sel ${v.sel} "${sub(v.value)}"`); } catch (e) { if (!step.optional) throw e; log(`type_sel miss ${v.sel}`); } break; }
      case "js": { let last; for (let a = 0; a < 4; a++) { try { const r = await page.evaluate(`(async()=>{ ${sub(v)} })()`); log(`js ok ${String(r ?? "").slice(0, 80)}`); (out.js_results = out.js_results || []).push(String(r ?? "").slice(0, 4000)); last = null; break; } catch (e) { last = e; await page.waitForTimeout(3000); } } if (last) { if (!step.optional) throw last; log(`js miss ${String(last).slice(0, 80)}`); } break; }
      case "netlog": { out.net = out.net || []; const want = new RegExp(v && v !== "on" ? v : "Chooser|Location|VisitShop|Retailer|Shop\\b|Address|Postal|Geolocation", "i");
        page.on("request", r => { const u = r.url(); if (/graphql/i.test(u) && want.test(u + (r.postData() || ""))) out.net.push({ m: r.method(), u: u.slice(0, 2500), b: (r.postData() || "").slice(0, 1500), t: Date.now() }); });
        page.on("response", async r => { const u = r.url(); if (/graphql/i.test(u) && want.test(u + (r.request().postData() || ""))) { try { const b = (await r.text()).slice(0, 6000); out.net.push({ resp: r.status(), u: u.slice(0, 200), b, t: Date.now() }); } catch {} } }); log("netlog on"); break; }
      case "type_dialog": { // type into the visible textbox inside the open dialog using real Playwright keystrokes
        const dlg = page.locator("[role=dialog], [aria-modal=true]").last(); const boxes = dlg.locator("input:not([type=hidden]):not([tabindex='-1']), [role=textbox], [contenteditable=true]"); const n = await boxes.count(); let picked = null;
        for (let i = 0; i < n; i++) { const b = boxes.nth(i); if (await b.isVisible().catch(() => false)) { picked = b; break; } }
        const info = await dlg.evaluate(d => Array.from(d.querySelectorAll("input,[role=textbox],[contenteditable=true]")).map(e => ({ tag: e.tagName, type: e.type, ph: e.placeholder, aria: e.getAttribute("aria-label"), tid: e.getAttribute("data-testid"), id: e.id, ti: e.tabIndex, vis: !!(e.offsetWidth || e.offsetHeight), val: e.value }))).catch(e => String(e));
        (out.js_results = out.js_results || []).push("dialog inputs: " + JSON.stringify(info).slice(0, 3000));
        if (!picked) { if (!step.optional) throw new Error("type_dialog: no visible textbox in dialog"); log("type_dialog miss"); break; }
        await picked.click({ timeout: 10000 }); await picked.pressSequentially(sub(v.value), { delay: 80 }); if (v.enter !== false) await picked.press("Enter"); log(`type_dialog "${sub(v.value)}"`); break; }
      case "type_marked": { // {sel, value, enter}: Playwright-native typing into a locator (real key events)
        const l = page.locator(sub(v.sel)).first(); try { await l.waitFor({ state: "visible", timeout: 15000 }); await l.scrollIntoViewIfNeeded(); await l.click({ timeout: 10000 }); await l.pressSequentially(sub(v.value), { delay: 90 }); if (v.enter) await l.press("Enter"); log(`type_marked ${v.sel}`); } catch (e) { if (!step.optional) throw e; log(`type_marked miss ${String(e).slice(0, 80)}`); } break; }
      case "js_houses": { try { const r = await page.evaluate(`(async()=>{ ${sub(v)} })()`); const j = typeof r === "string" ? JSON.parse(r) : r; out.js_houses = j.houses || []; out.js_store = j.store || null; out.js_debug = String(j.debug || "").slice(0, 3000); log(`js_houses ${out.js_houses.length} store ${out.js_store}`); } catch (e) { out.js_debug = String(e).slice(0, 500); if (!step.optional) throw e; log(`js_houses miss ${String(e).slice(0, 80)}`); } break; }
      case "press": await page.keyboard.press(v); log(`press ${v}`); break;
      default: log(`unknown step ${kind}`);
    }
  } catch (e) { if (step.optional) log(`optional step ${kind} skipped: ${String(e).slice(0, 80)}`); else throw e; }
}

async function captureStore(page, patterns) {
  const text = await page.evaluate(() => document.body.innerText);
  for (const p of patterns) { const m = text.match(new RegExp(p, "i")); if (m) return (m[1] || m[0]).trim().slice(0, 120); }
  return null;
}

async function extractProducts(page, cardSelector) {
  return await page.evaluate((cardSelector) => {
    const priceRe = /\$\s?\d{1,4}\.\d{2}/; const seen = new Set(); const items = [];
    let cards = cardSelector ? Array.from(document.querySelectorAll(cardSelector)) : [];
    if (!cards.length) {
      const leaves = Array.from(document.querySelectorAll("body *")).filter(el => el.childElementCount === 0 && priceRe.test(el.textContent || "") && (el.textContent || "").trim().length < 40);
      const nPrice = el => el.querySelectorAll ? Array.from(el.querySelectorAll("*")).filter(x => x.childElementCount === 0 && priceRe.test(x.textContent || "") && (x.textContent || "").trim().length < 40).length : 0;
      for (const el of leaves) { let c = el, best = el; for (let i = 0; i < 10 && c.parentElement; i++) { c = c.parentElement; const t = c.innerText || ""; if (t.length > 1500 || nPrice(c) > 3) break; best = c; } cards.push(best); }
    }
    for (const card of cards) {
      const txt = (card.innerText || "").trim(); if (!txt || seen.has(txt) || !priceRe.test(txt)) continue; seen.add(txt);
      const lines = txt.split("\n").map(s => s.trim()).filter(Boolean);
      const price = (txt.match(priceRe) || [""])[0].replace(/\s/g, "");
      const junk = /^(\$\d+$|[★☆\s]+$|\(\d[\d,.k]*\)$|buy \d|gluten|vegan|organic$|keto|low |non-gmo|original price|add|add to cart|sale|save|sponsored|\d+% off|.*de descuento|ship|pickup|delivery|in stock|low stock|snap|ebt|sign in|view offer|options|join prime|current price|original price|best seller|rated |\d+(\.\d+)? out of 5|\d+ reviews?|each|\$?\d+(\.\d+)?\s?(¢|\/|per)\s?\w+)/i;
      const cands = lines.filter(l => l.length > 3 && !priceRe.test(l) && !junk.test(l) && !/^\d+(\.\d+)?\s?(oz|fl oz|lb|ct|g|ml)\b/i.test(l));
      if (!cands.length) continue;                       // Prime sub-cards and price-only fragments
      const name = cands.reduce((a, b) => (b.length > a.length ? b : a), "");
      const brand = (cands[0] !== name && cands[0].length < 40) ? cands[0] : ((card.querySelector("[class*=brand i], [data-testid*=brand i]")?.textContent || "").trim() || null);
      const size = (txt.match(/\b\d+(\.\d+)?\s?(fl oz|fl\. oz|oz|ounce|lb|lbs|ct|count|g|ml|l)\b/i) || [""])[0];
      items.push({ name, brand, price, size, img: card.querySelector("img")?.src || null, link: card.querySelector("a[href]")?.href || null, card_text: lines.slice(0, 8) });
    }
    return items;
  }, cardSelector || null);
}

function extractFromText(text) {
  const priceRe = /^\$\s?\d{1,4}\.\d{2}$/; const anyPrice = /\$\s?\d{1,4}\.\d{2}/;
  const junk = /^(add|add to cart|sale|save|sponsored|\d+% off|ship|pickup|delivery|in stock|low stock|snap|ebt|sign in.*|view offer|options|current price.*|original price.*|your price.*|price per.*|\(.*\/.*\)|best seller|rated .*|\d+ reviews?|\d+|each|buy \d.*|price cut|now\$.*|clearance|[★☆ ]+|gluten-free|vegan|organic|low price|rollback|\d+(\.\d+)?\s?(oz|fl oz|lb|ct|g|ml)\b.*)$/i;
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean); const items = []; const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!priceRe.test(lines[i])) continue;
    const win = []; for (let j = Math.max(0, i - 5); j <= Math.min(lines.length - 1, i + 5); j++) if (j !== i) win.push(lines[j]);
    const cands = win.filter(l => l.length > 8 && l.length < 120 && /[a-z]/i.test(l) && !anyPrice.test(l) && !junk.test(l));
    if (!cands.length) continue;
    const promo = /^(coupon|earn|points|clip|save \$|buy \d|get \d|limit \d|\d+ for \$|when you|with card|member|sponsored|rated|★|extra \d+% off|\d+% off|\$\d+ extrabucks|extrabucks|bogo|free shipping|online and in-store|add to cart|\d+\/\$|out of stock|in stock|low stock|was$|\d+ colors?$)/i; const sizeOnly = /^\d+(\.\d+)?\s?(fl oz|fl\. oz|oz|ounce|lb|lbs|ct|count|g|ml|pk|pack)\b/i;
    const after = []; for (let j = i + 1; j <= Math.min(lines.length - 1, i + 5); j++) { const l = lines[j]; if (priceRe.test(l)) break; if (l.length > 8 && l.length < 120 && /[a-z]/i.test(l) && !anyPrice.test(l) && !junk.test(l) && !promo.test(l) && !sizeOnly.test(l)) after.push(l); }
    const clean = cands.filter(l => !promo.test(l) && !sizeOnly.test(l));
    const name = after[0] || (clean.length ? clean : cands).reduce((a, b) => (b.length > a.length ? b : a), ""); const key = name + "|" + lines[i];
    if (seen.has(key)) continue; seen.add(key);
    const size = (name.match(/\b\d+(\.\d+)?\s?(fl oz|fl\. oz|oz|ounce|lb|lbs|ct|count|g|ml)\b/i) || [""])[0];
    items.push({ name, brand: null, price: lines[i].replace(/\s/g, ""), size, img: null, link: null, card_text: lines.slice(Math.max(0, i - 2), i + 4), via: "text" });
  }
  return items;
}

log(`auth user=${user} password_len=${pass.length} endpoint=brd.superproxy.io:9222`);
let browser = null, page = null;
try {
  browser = await chromium.connectOverCDP(wsEndpoint, { timeout: 120000 }); log("connected to Bright Data Scraping Browser");
  page = await browser.newPage(); page.setDefaultTimeout(60000); await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
  const steps = block.steps || [{ goto: block.home_url }, { wait: 3000 }, { search: {} }, { wait: 5000 }, { scroll: 4 }];
  const attempts = block.attempts || 1; // re-run the whole recipe in a fresh page when the store does not pin
  for (let att = 1; att <= attempts; att++) {
    if (att > 1) { log(`attempt ${att}: store not pinned, fresh page`); try { await page.close(); } catch {} page = await browser.newPage(); page.setDefaultTimeout(60000); await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {}); }
  let stepErr = null;
  for (const step of steps) {
    try { await runStep(page, step); } catch (e) { if (att < attempts) { stepErr = e; log(`step failed (${String(e).slice(0, 80)}), will retry recipe`); break; } throw e; }
    if (step.goto) { try { const cdp = await page.context().newCDPSession(page); await cdp.send("Captcha.waitForSolve", { detectTimeout: 8000 }); log("captcha check passed"); } catch (e) { log(`captcha hook: ${String(e).slice(0, 60)}`); } }
  }
  out.url_final = page.url();
  if (block.store_js) { try { out.store_set = await page.evaluate(block.store_js); } catch (e) { log(`store_js failed ${String(e).slice(0,60)}`); } }
  if (!out.store_set) out.store_set = await captureStore(page, block.store_patterns || ["Delivering to\\s*(\\d{5})", "Pickup at\\s*([^\\n|]{3,60})", "(?:My Store|Your store|Shopping at|Store:)\\s*[:\\-]?\\s*([^\\n]{3,80})"]);
  log(`store_set: ${out.store_set}`);
  if (stepErr) { out.store_set = null; continue; }
  if (out.store_set && !/UNPINNED|^null$/i.test(String(out.store_set)) && (!block.store_expect || new RegExp(block.store_expect, "i").test(String(out.store_set)))) break;
  if (att < attempts) { out.store_set = null; continue; }
  }
  out.houses = await extractProducts(page, block.card_selector);
  let text = await page.evaluate(() => document.body.innerText); out.raw_text_chars = text.length;
  if (out.houses.length < 5 && !block.no_reload) { log("few houses, reloading once"); await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 }).catch(() => {}); await page.waitForTimeout(8000); for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 1500); await page.waitForTimeout(1500); } out.houses = await extractProducts(page, block.card_selector); text = await page.evaluate(() => document.body.innerText); out.raw_text_chars = text.length; out.reloaded = true; }
  const fromText = extractFromText(text); out.houses_text = fromText.length;
  if (fromText.length > out.houses.length) { log(`text parser wins: ${fromText.length} vs ${out.houses.length}`); out.houses_dom = out.houses.length; out.houses = fromText; }
  if (out.js_houses && out.js_houses.length) { out.houses_page = out.houses.length; out.houses = out.js_houses; if (out.js_store) out.store_set = out.js_store; log(`js_houses override: ${out.houses.length}`); }
  fs.writeFileSync(path.join(outDir, `${day}.txt`), text);
  await page.screenshot({ path: path.join(outDir, `${day}.png`) });
  log(`extracted ${out.houses.length} houses; raw text ${text.length} chars`);
} catch (e) {
  out.error = String(e).slice(0, 500); log(`ERROR ${out.error}`);
  try { if (page) await page.screenshot({ path: path.join(outDir, `${day}-error.png`) }); } catch {}
} finally {
  fs.writeFileSync(path.join(outDir, `${day}.json`), JSON.stringify(out, null, 2));
  try { if (browser) await browser.close(); } catch {}
}
console.log(`\nRESULT block=${out.block_id} store=${out.store_set} houses=${out.houses.length} error=${out.error}`);
if (out.error) process.exit(1);
