/**
 * WirTech — Cloudflare Worker (single file, zero deps, ES modules)
 * ======================================================================
 * Brand: WirTech — same data model & UX as Deliverable A (Python scraper + Pages)
 *
 * Routes:
 *   GET /                           → full news website (inline HTML/CSS/JS)
 *   GET /api/news                   → JSON { meta, categories, items }
 *   GET /api/news?category=Technology&source=google_news
 *   GET /health                     → { ok, version, cachedAt }
 *
 * Features:
 *   - Fetches Google News RSS per topic + Perplexity Discover REST feed
 *   - Resolves Google redirect links, extracts all publisher links per story
 *   - Fetches full text + images from each publisher link (concurrency-pooled)
 *   - Fallback across sibling links, dedupe by canonical URL + fuzzy title
 *   - Jalali (Solar Hijri) conversion pure JS — no deps, correct leap years
 *   - Shared category set + same card UI (source badges, time buckets, reader modal)
 *   - Respects Workers limits:
 *       • cap stories per category (MAX_PER_CATEGORY)
 *       • cap total subrequests (MAX_SUBREQUESTS=40 for free plan 50 limit)
 *       • concurrency pool (CONCURRENCY=6)
 *       • aggressive caching: Cache API + optional KV binding `WIRTECH_KV` (graceful fallback)
 *       • stale-while-revalidate + scheduled() cron handler for instant page loads
 *
 * Deploy:
 *   1) Create a Worker: `wrangler deploy` (see wrangler.toml example below)
 *   2) Optional KV: `wrangler kv:namespace create WIRTECH_KV` and bind in wrangler.toml
 *   3) Cron: `crons = ["*\/30 * * * *"]` triggers scheduled() to refresh cache
 *
 * ── wrangler.toml example ─────────────────────────────────────────────────
 * name = "wirtech"
 * main = "worker.js"
 * compatibility_date = "2024-12-01"
 *
 * [vars]
 * WIRTECH_HL = "en-US"
 * WIRTECH_GL = "US"
 * WIRTECH_CEID = "US:en"
 *
 * # Optional KV (recommended for KV read-after-write + longer persistence)
 * # [[kv_namespaces]]
 * # binding = "WIRTECH_KV"
 * # id = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
 *
 * [triggers]
 * crons = ["*\/30 * * * *"]
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Change region/language: set WIRTECH_HL / WIRTECH_GL / WIRTECH_CEID vars
 *   e.g. for German edition: hl=de, gl=DE, ceid=DE:de
 *
 * Author: WirTech — 2026
 */

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────
const GOOGLE_NEWS_CONFIG = {
  hl: "en-US",
  gl: "US",
  ceid: "US:en",
  rssBase: "https://news.google.com/rss",
  rssTopicBase: "https://news.google.com/rss/headlines/section/topic",
};
const GOOGLE_TOPICS = {
  World: "WORLD",
  Business: "BUSINESS",
  Technology: "TECHNOLOGY",
  Science: "SCIENCE",
  Health: "HEALTH",
  Sports: "SPORTS",
  Entertainment: "ENTERTAINMENT",
  Top: null,
};
const PERPLEXITY_CONFIG = {
  base: "https://www.perplexity.ai",
  restFeed: "https://www.perplexity.ai/rest/discover/feed",
  limitPerCategory: 12,
  categories: ["top", "tech", "finance", "arts", "sports", "entertainment"],
};
const SHARED_CATEGORIES = ["World","Business","Technology","Science","Health","Sports","Entertainment","Politics","Other"];
const CATEGORY_MAP = {
  "world":"World","nation":"Politics","u.s.":"Politics","politics":"Politics",
  "business":"Business","technology":"Technology","tech":"Technology","tech & science":"Technology",
  "science":"Science","health":"Health","sports":"Sports","sport":"Sports",
  "entertainment":"Entertainment","arts & culture":"Entertainment","arts":"Entertainment",
  "finance":"Business","top stories":"Other","top":"Other","home":"Other","for you":"Other",
};
const SCRAPER_LIMITS = {
  maxPerCategory: 8,        // per category cap (Worker subrequest budget)
  maxTotal: 60,              // global cap
  maxArticleFetches: 40,     // free plan is 50 subrequests per eyeball request
  minTextChars: 300,
  concurrency: 6,
  timeoutMs: 8000,
};

const CACHE_KEY = "https://wirtech.cache/news.json";
const CACHE_TTL_SEC = 60 * 25; // 25 min cache, refreshed every 30 min via cron
const STALE_TTL_SEC = 60 * 60 * 4; // serve stale up to 4h if origin fails

// ─────────────────────────────────────────────────────────────────────────────
// Jalali (Solar Hijri) — pure JS, port of scraper/jalali.py (jalali-core)
// Validated: 2026-03-21 → 1405/01/01, 2026-12-03 → 1405/09/12
// ─────────────────────────────────────────────────────────────────────────────
const _gDaysInMonth = [31,28,31,30,31,30,31,31,30,31,30,31];
const _jDaysInMonth = [31,31,31,31,31,31,30,30,30,30,30,29];
function div(a,b){ return Math.floor(a/b); }

function gregorianToJalali(gy,gm,gd){
  let gy2=gy-1600, gm0=gm-1;
  let jDayNo=365*gy2 + div(gy2+3,4) - div(gy2+99,100) + div(gy2+399,400) + gd -1 -79;
  for(let i=0;i<gm0;i++) jDayNo+= _gDaysInMonth[i];
  if(gm0>1 && ((gy2%4===0 && gy2%100!==0) || gy2%400===0)) jDayNo+=1;
  let jNp=div(jDayNo,12053); jDayNo%=12053;
  let jy=979+33*jNp+4*div(jDayNo,1461); jDayNo%=1461;
  if(jDayNo>=366){ jDayNo-=1; jy+= div(jDayNo,365); jDayNo%=365; }
  let i=0;
  for(i=0;i<11;i++){
    if(!(jDayNo >= _jDaysInMonth[i])){ i-=1; break; }
    jDayNo-= _jDaysInMonth[i];
  }
  return [jy, i+2, jDayNo+1];
}
function jalaliToGregorian(jy,jm,jd){
  let jy2=jy-979;
  let gDayNo=365*jy2 + div(jy2,33)*8 + div(jy2%33+3,4) + jd -1 +79;
  for(let i=0;i<jm-1;i++) gDayNo+= _jDaysInMonth[i];
  let gy=1600+400*div(gDayNo,146097); gDayNo%=146097;
  let leap=1;
  if(gDayNo>=36525){ gDayNo-=1; gy+=100*div(gDayNo,36524); gDayNo%=36524; if(gDayNo>=365) gDayNo+=1; else leap=0; }
  gy+=4*div(gDayNo,1461); gDayNo%=1461;
  if(gDayNo>=366){ leap=0; gDayNo-=1; gy+= div(gDayNo,365); gDayNo%=365; }
  let i=0;
  while(gDayNo >= _gDaysInMonth[i] + (i===1&&leap?1:0)){ gDayNo-= _gDaysInMonth[i] + (i===1&&leap?1:0); i++; }
  return [gy, i+1, gDayNo+1];
}
function jalaliIsLeap(jy){ return jy%33===1||jy%33===5||jy%33===9||jy%33===13||jy%33===17||jy%33===22||jy%33===26||jy%33===30; }
function formatJalali(dtUtc){
  // dtUtc is Date in UTC, format in Asia/Tehran
  const tehran = new Date(dtUtc.toLocaleString("en-US", {timeZone:"Asia/Tehran"}));
  // Use gregorian parts of tehran local time
  // We need local date parts: use Intl
  const fmt = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Tehran", year:"numeric", month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit", hour12:false});
  const parts = fmt.formatToParts(dtUtc);
  const y = parseInt(parts.find(p=>p.type==="year").value);
  const m = parseInt(parts.find(p=>p.type==="month").value);
  const d = parseInt(parts.find(p=>p.type==="day").value);
  const hh = parts.find(p=>p.type==="hour").value;
  const mm = parts.find(p=>p.type==="minute").value;
  const [jy,jm,jd] = gregorianToJalali(y,m,d);
  return `${String(jy).padStart(4,"0")}/${String(jm).padStart(2,"0")}/${String(jd).padStart(2,"0")} - ${hh}:${mm}`;
}
function formatGregorian(dtUtc){
  return dtUtc.toISOString().replace("T"," ").slice(0,16)+" UTC";
}

// ─────────────────────────────────────────────────────────────────────────────
// Category helpers
// ─────────────────────────────────────────────────────────────────────────────
function normalizeCategory(raw){
  if(!raw) return "Other";
  const key=String(raw).trim().toLowerCase();
  if(CATEGORY_MAP[key]) return CATEGORY_MAP[key];
  for(const [alias,shared] of Object.entries(CATEGORY_MAP)){
    if(key.includes(alias)) return shared;
  }
  const cap = raw.trim().charAt(0).toUpperCase()+raw.trim().slice(1).toLowerCase();
  if(SHARED_CATEGORIES.includes(cap)) return cap;
  return "Other";
}

// ─────────────────────────────────────────────────────────────────────────────
// URL helpers
// ─────────────────────────────────────────────────────────────────────────────
function stableId(url){
  // simple hash (djb2) — deterministic, fast, no crypto needed in Worker
  let h=5381;
  for(let i=0;i<url.length;i++) h = ((h<<5)+h) + url.charCodeAt(i);
  return (h>>>0).toString(16).padStart(8,"0") + url.length.toString(16);
}
function canonicalUrl(url){
  if(!url) return "";
  try{
    const u=new URL(url);
    let host=u.hostname.toLowerCase().replace(/^www\./,"");
    let path=u.pathname.replace(/\/$/,"") || "/";
    let q="";
    if(u.search){
      const keep=[];
      for(const [k,v] of u.searchParams.entries()){
        if(k.startsWith("utm_") || ["fbclid","gclid","igshid","mc_cid","mc_eid"].includes(k.toLowerCase())) continue;
        keep.push(`${k}=${v}`);
      }
      if(keep.length) q="?"+keep.join("&");
    }
    return `https://${host}${path}${q}`.toLowerCase();
  }catch{ return (url||"").toLowerCase().trim(); }
}
function titleSimilarity(a,b){
  if(!a||!b) return 0;
  const wa=new Set((a.toLowerCase().match(/\w+/g)||[]));
  const wb=new Set((b.toLowerCase().match(/\w+/g)||[]));
  if(wa.size===0||wb.size===0) return 0;
  let inter=0; for(const w of wa) if(wb.has(w)) inter++;
  const uni=new Set([...wa,...wb]).size;
  return inter/uni;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch helpers (with retry, timeout, headers)
// ─────────────────────────────────────────────────────────────────────────────
async function fetchWithRetry(url, opts={}, retries=1){
  const controller=new AbortController();
  const t=setTimeout(()=>controller.abort(), opts.timeoutMs||SCRAPER_LIMITS.timeoutMs);
  const headers={
    "User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    "Accept": opts.accept||"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    ...opts.headers,
  };
  try{
    const res=await fetch(url, {...opts, headers, signal:controller.signal, redirect: opts.redirect||"follow", cf: opts.cf});
    clearTimeout(t);
    if(res.status===429 && retries>0){ await sleep(1200); return fetchWithRetry(url, opts, retries-1); }
    return res;
  }catch(e){
    clearTimeout(t);
    if(retries>0){ await sleep(600); return fetchWithRetry(url, opts, retries-1); }
    throw e;
  }
}
function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

async function poolAll(tasks, concurrency){
  const results=[]; let idx=0;
  const workers=Array(concurrency).fill(0).map(async ()=>{
    while(idx<tasks.length){
      const i=idx++; 
      try{ results[i]=await tasks[i](); }catch(e){ results[i]=null; }
    }
  });
  await Promise.all(workers);
  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// Google News: RSS
// ─────────────────────────────────────────────────────────────────────────────
function rssUrlForTopic(topic){
  const {hl,gl,ceid,rssBase,rssTopicBase}=GOOGLE_NEWS_CONFIG;
  if(!topic) return `${rssBase}?hl=${hl}&gl=${gl}&ceid=${ceid}`;
  return `${rssTopicBase}/${topic}?hl=${hl}&gl=${gl}&ceid=${ceid}`;
}
function decodeGoogleNewsUrl(googleUrl){
  const m=googleUrl.match(/\/rss\/articles\/(CBM[^?&#]+)/);
  if(!m) return null;
  const cbm=m[1];
  for(const pad of ["","=","==","==="]){
    try{
      const raw=atob(cbm.replace(/-/g,"+").replace(/_/g,"/")+pad);
      const matches=raw.match(/https?:\/\/[^\s"'<>\x00-\x1F]+/g);
      if(matches){
        for(const u of matches){
          const clean=u.replace(/[\x00]+.*$/,"").trim();
          if(clean.length>12 && !clean.includes("google.com") && clean.includes(".")) return clean;
        }
      }
    }catch{}
  }
  return null;
}
function extractRedirectFromHtml(html){
  if(!html) return null;
  let m = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]*content=["'][^"']*url\s*=\s*([^"']+)["']/i);
  if(m){ let u=m[1].replace(/&amp;/g,"&").trim(); if(u.startsWith("http") && !u.includes("google.com")) return u; }
  m = html.match(/content=["']0;\s*url=([^"']+)["']/i);
  if(m){ let u=m[1].replace(/&amp;/g,"&").trim(); if(u.startsWith("http") && !u.includes("google.com")) return u; }
  m = html.match(/data-n-a=["']([^"']+)["']/);
  if(m && m[1].startsWith("http")) return m[1].replace(/&amp;/g,"&");
  m = html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/);
  if(m && !m[1].includes("google.com")) return m[1].replace(/&amp;/g,"&");
  for(const href of [...html.matchAll(/href=["'](https?:\/\/[^"']+)["']/g)].map(x=>x[1].replace(/&amp;/g,"&"))){
    if(!href.includes("google.com") && !href.includes("gstatic.com") && href.length>20 && href.includes(".")) return href;
  }
  m = html.match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i);
  if(m && !m[1].includes("google.com")) return m[1].replace(/&amp;/g,"&");
  return null;
}
async function resolveGoogleNewsUrl(googleUrl){
  if(!googleUrl.includes("news.google.com")) return googleUrl;
  try{
    const res=await fetchWithRetry(googleUrl, {redirect:"manual", accept:"*/*", headers:{Accept:"*/*"}}, 0);
    const loc=res.headers.get("location")||res.headers.get("Location");
    if(loc && !loc.includes("news.google.com") && loc.startsWith("http")) return loc;
    if(res.url && !res.url.includes("news.google.com") && res.url!==googleUrl) return res.url;
  }catch{}
  try{
    const res=await fetchWithRetry(googleUrl, {redirect:"follow", accept:"text/html", headers:{Accept:"text/html","Referer":"https://news.google.com/"}}, 0);
    if(res.url && !res.url.includes("news.google.com") && res.url.startsWith("http")) return res.url;
    const html=await res.text();
    if(html && html.length<50000){
      const extracted=extractRedirectFromHtml(html);
      if(extracted) return extracted;
    }
  }catch{}
  try{
    const res=await fetchWithRetry(googleUrl, {redirect:"manual", accept:"text/html"}, 0);
    const html=await res.text();
    if(html){
      const extracted=extractRedirectFromHtml(html);
      if(extracted) return extracted;
    }
  }catch{}
  const decoded=decodeGoogleNewsUrl(googleUrl);
  return decoded||googleUrl;
}
function parsePubDate(raw){
  if(!raw) return new Date();
  try{
    const d=new Date(raw);
    if(!isNaN(d)) return d;
  }catch{}
  return new Date();
}
function extractSublinks(description){
  const links=[];
  if(!description) return links;
  const re=/href="([^"]+)"/g;
  let m; while((m=re.exec(description))){ if(m[1].startsWith("http")) links.push(m[1]); }
  return links.slice(0,5);
}
function parseRssXml(xml, categoryLabel){
  const items=[];
  const itemRe=/<item>([\s\S]*?)<\/item>/g;
  let m;
  while((m=itemRe.exec(xml))){
    const block=m[1];
    const get=(tag)=>{
      const rx=new RegExp(`<${tag}(?:[^>]*?)>([\\s\\S]*?)<\\/${tag}>`,"i");
      const mm=block.match(rx);
      return mm ? mm[1].replace("<![CDATA[","").replace("]]>","").trim() : "";
    };
    const titleRaw=get("title");
    const linkRaw=get("link");
    const guid=get("guid")||linkRaw;
    const pubRaw=get("pubDate");
    const descRaw=get("description");
    let publisher="";
    const srcM=block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    if(srcM) publisher=srcM[1].trim();
    let title=titleRaw;
    if(titleRaw.includes(" - ")){
      const parts=titleRaw.split(" - ");
      const maybeTitle=parts[parts.length-1];
      if(maybeTitle.length>10){
        title=maybeTitle.trim();
        if(!publisher) publisher=parts[0].trim();
      }
    }
    const pubDate=parsePubDate(pubRaw);
    const sublinks=extractSublinks(descRaw);
    const caption=descRaw.replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim().slice(0,500);
    // Try to extract RSS image (media:content, enclosure, img in description)
    let rssImage=null;
    let mImg=block.match(/url=["'](https?:\/\/[^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/i);
    if(mImg) rssImage=mImg[1];
    else {
      const imgM=descRaw.match(/<img[^>]+src=["']([^"']+)["']/i);
      if(imgM && imgM[1].startsWith("http")) rssImage=imgM[1];
    }
    items.push({
      title, titleRaw,
      linkGoogle: linkRaw,
      guid,
      publisher,
      pubDate,
      category: categoryLabel,
      categoryNormalized: normalizeCategory(categoryLabel),
      description: caption,
      sublinksGoogle: sublinks,
      rssImage,
      source:"google_news",
    });
  }
  return items;
}
async function fetchGoogleNews(){
  const stories=[];
  for(const [catLabel, topicId] of Object.entries(GOOGLE_TOPICS)){
    const url=rssUrlForTopic(topicId);
    try{
      const res=await fetchWithRetry(url, {accept:"application/rss+xml, application/xml;q=0.9, */*;q=0.8"});
      if(!res.ok){ console.log(`[google] ${catLabel} HTTP ${res.status}`); continue; }
      const xml=await res.text();
      const items=parseRssXml(xml, catLabel);
      console.log(`[google] ${catLabel}: ${items.length} items`);
      stories.push(...items);
    }catch(e){ console.log(`[google] ${catLabel} error: ${e.message}`); }
    await sleep(250);
  }
  // Resolve links (batched, capped)
  const toResolve=stories.slice(0, SCRAPER_LIMITS.maxArticleFetches);
  const cacheMap=new Map();
  const tasks=toResolve.map(s=> async ()=>{
    const g=s.linkGoogle;
    if(cacheMap.has(g)){ s.linkResolved=cacheMap.get(g); return; }
    try{
      const r=await resolveGoogleNewsUrl(g);
      s.linkResolved=r; cacheMap.set(g,r);
    }catch{ s.linkResolved=decodeGoogleNewsUrl(g)||g; cacheMap.set(g,s.linkResolved); }
    const subs=[];
    for(const sub of (s.sublinksGoogle||[])){
      if(cacheMap.has(sub)) subs.push(cacheMap.get(sub));
      else{
        try{ const r=await resolveGoogleNewsUrl(sub); cacheMap.set(sub,r); subs.push(r);}catch{ subs.push(decodeGoogleNewsUrl(sub)||sub); }
      }
    }
    s.sublinksResolved=subs;
  });
  await poolAll(tasks, 4);
  for(const s of stories.slice(toResolve.length)){
    s.linkResolved=decodeGoogleNewsUrl(s.linkGoogle)||s.linkGoogle;
    s.sublinksResolved=(s.sublinksGoogle||[]).map(u=> decodeGoogleNewsUrl(u)||u);
  }
  console.log(`[google] total ${stories.length} raw`);
  return stories;
}

// ─────────────────────────────────────────────────────────────────────────────
// Perplexity: REST + HTML fallback
// ─────────────────────────────────────────────────────────────────────────────
const PPLX_HEADERS={
  "Accept":"application/json, text/plain, */*",
  "Accept-Language":"en-US,en;q=0.9",
  "Referer":"https://www.perplexity.ai/discover",
  "Origin":"https://www.perplexity.ai",
};
async function fetchPerplexityRestCategory(category, limit=12, cursor=null){
  let url=`${PERPLEXITY_CONFIG.restFeed}?category=${encodeURIComponent(category)}&limit=${limit}`;
  if(cursor) url+=`&cursor=${encodeURIComponent(cursor)}`;
  try{
    const res=await fetchWithRetry(url, {headers:PPLX_HEADERS, accept:"application/json"});
    if(res.status===429){ await sleep(2000); return fetchPerplexityRestCategory(category, limit, cursor); }
    if(!res.ok) return [[], null];
    const data=await res.json();
    let stories=data.stories||data.data||data.items||[];
    if(data.data && data.data.stories) stories=data.data.stories;
    if(!Array.isArray(stories)) stories=[];
    const next=data.nextCursor||data.next_cursor||data.cursor||null;
    return [stories, next];
  }catch(e){ console.log(`[pplx] rest ${category} error: ${e.message}`); return [[], null]; }
}
async function fetchPerplexityHTMLFallback(){
  try{
    const res=await fetchWithRetry(PERPLEXITY_CONFIG.base+"/discover", {accept:"text/html"});
    if(!res.ok) return [];
    const html=await res.text();
    const stories=[];
    // __NEXT_DATA__
    const re=/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/g;
    let m;
    while((m=re.exec(html))){
      try{
        const data=JSON.parse(m[1]);
        (function walk(obj){
          if(!obj||typeof obj!=="object") return;
          if(Array.isArray(obj)){ obj.forEach(walk); return; }
          if(obj.stories && Array.isArray(obj.stories)) stories.push(...obj.stories);
          if(obj.discoverFeed && Array.isArray(obj.discoverFeed)) stories.push(...obj.discoverFeed);
          for(const v of Object.values(obj)) walk(v);
        })(data);
      }catch{}
    }
    // try find scripts with application/json containing discover
    const re2=/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
    while((m=re2.exec(html))){
      if(!/discover|perplexity/i.test(m[1])) continue;
      try{
        const data=JSON.parse(m[1]);
        (function walk2(o){
          if(!o||typeof o!=="object") return;
          if(Array.isArray(o)){ o.forEach(walk2); return; }
          if(o.title && o.sources) stories.push(o);
          for(const v of Object.values(o)) walk2(v);
        })(data);
      }catch{}
    }
    // dedupe
    const seen=new Set(); const uniq=[];
    for(const s of stories){ const id=s.id||s.slug||s.title; if(id&&!seen.has(id)){ seen.add(id); uniq.push(s); } }
    console.log(`[pplx] HTML fallback: ${uniq.length}`);
    return uniq;
  }catch(e){ console.log(`[pplx] HTML fallback error: ${e.message}`); return []; }
}
function normalizePplxStory(raw, category){
  try{
    const title=(raw.title||raw.headline||"").trim();
    const summary=(raw.summary||raw.description||raw.caption||"").trim();
    if(!title) return null;
    const contentHint=(raw.content||raw.body||raw.contentMarkdown||"").trim();
    const pubRaw=raw.publishedAt||raw.published_at||raw.pubDate||raw.date;
    let pubDate=new Date();
    if(typeof pubRaw==="string"){ const d=new Date(pubRaw); if(!isNaN(d)) pubDate=d; }
    else if(typeof pubRaw==="number"){ pubDate=new Date(pubRaw); }
    let sources=raw.sources||raw.citedSources||raw.links||[];
    if(sources && typeof sources==="object" && !Array.isArray(sources) && sources.items) sources=sources.items;
    if(!Array.isArray(sources)) sources=[];
    const links=[];
    for(const src of sources){
      if(typeof src==="string") links.push({url:src, publisher:"", has_full_text:false});
      else if(src && typeof src==="object"){
        const url=src.url||src.link||src.href||"";
        if(url) links.push({url:url.trim(), publisher:(src.publisher||src.source||src.title||"").trim(), has_full_text:false});
      }
    }
    // Try many image keys
    let image="";
    for(const k of ["imageUrl","image_url","image","thumbnail","thumbnailUrl","thumbnail_url","banner","bannerImage","coverImage","heroImage","ogImage","photo","img"]){
      const v=raw[k];
      if(typeof v==="string" && v.startsWith("http")){ image=v; break; }
      if(v && typeof v==="object" && v.url && v.url.startsWith("http")){ image=v.url; break; }
      if(Array.isArray(v) && v[0] && typeof v[0]==="string" && v[0].startsWith("http")){ image=v[0]; break; }
    }
    if(!image && raw._detail_image) image=raw._detail_image;
    let internalUrl="";
    const slug=raw.slug||raw.id;
    if(slug) internalUrl=`https://www.perplexity.ai/discover/article/${slug}`;
    const catNorm=normalizeCategory(category==="top" ? (raw.category||category) : category);
    return {
      title, summary, contentHint, pubDate,
      category: catNorm, categoryRaw: category,
      publisher:"Perplexity",
      image: typeof image==="string" ? image : "",
      links, internalUrl, rawId: raw.id||title.slice(0,16),
      source:"perplexity",
    };
  }catch{ return null; }
}
async function fetchPerplexity(){
  const all=[];
  let restOk=0;
  for(const cat of PERPLEXITY_CONFIG.categories){
    const [stories, nextCursor]=await fetchPerplexityRestCategory(cat, PERPLEXITY_CONFIG.limitPerCategory);
    if(stories.length){ restOk++; for(const raw of stories){ const n=normalizePplxStory(raw, cat); if(n) all.push(n); }
      if(nextCursor && all.length<60){
        await sleep(500);
        const [more]=await fetchPerplexityRestCategory(cat, 8, nextCursor);
        for(const raw of more){ const n=normalizePplxStory(raw, cat); if(n) all.push(n); }
      }
    }
    await sleep(400);
  }
  if(restOk===0 || all.length<5){
    const htmlStories=await fetchPerplexityHTMLFallback();
    for(const raw of htmlStories){ const n=normalizePplxStory(raw, raw.category||"top"); if(n) all.push(n); }
  }
  // dedupe by title
  const seen=new Set(); const uniq=[];
  for(const s of all){ const k=s.title.toLowerCase().trim(); if(!seen.has(k)){ seen.add(k); uniq.push(s); } }
  console.log(`[pplx] total ${uniq.length} unique (restOk=${restOk})`);
  return uniq;
}

// ─────────────────────────────────────────────────────────────────────────────
// Article extraction (lightweight, no deps — HTMLRewriter-style regex)
// ─────────────────────────────────────────────────────────────────────────────
function extractArticle(html, url){
  // title
  let title="";
  const ogTitle=html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
  if(ogTitle) title=ogTitle[1].trim();
  if(!title){
    const t=html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if(t){ title=t[1].replace(/\s+[|\-–—]\s+.*$/,"").trim(); }
  }
  if(!title){
    const h1=html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if(h1) title=h1[1].replace(/<[^>]+>/g,"").trim();
  }
  // JSON-LD images + publisher
  const jsonLdImages=[]; let publisher=null;
  const ldRe=/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let lm;
  while((lm=ldRe.exec(html))){
    try{
      const data=JSON.parse(lm[1]);
      const objs=Array.isArray(data)?data:[data];
      for(const obj of objs){
        if(!obj||typeof obj!=="object") continue;
        if(obj["@graph"]){ objs.push(...obj["@graph"]); continue; }
        for(const key of ["image","thumbnailUrl","thumbnail"]){
          const v=obj[key];
          if(!v) continue;
          if(typeof v==="string") jsonLdImages.push(v);
          else if(v.url) jsonLdImages.push(v.url);
          else if(Array.isArray(v)) for(const it of v){ if(typeof it==="string") jsonLdImages.push(it); else if(it.url) jsonLdImages.push(it.url); }
        }
        const pub=obj.publisher;
        if(pub && typeof pub==="object" && pub.name) publisher=pub.name;
        else if(typeof pub==="string") publisher=pub;
      }
    }catch{}
  }
  // published time
  let publishedAt=null;
  const timePatterns=[
    /<meta[^>]+property=["']article:published_time["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+name=["']parsely-pub-date["'][^>]*content=["']([^"']+)["']/i,
    /"datePublished"\s*:\s*"([^"]+)"/i,
    /<time[^>]+datetime=["']([^"']+)["']/i,
  ];
  for(const rx of timePatterns){
    const mm=html.match(rx);
    if(mm){ const d=new Date(mm[1]); if(!isNaN(d)) {publishedAt=d; break;} }
  }
  if(!publishedAt) publishedAt=new Date();

  // text: try <article>, then .post-content etc, then <p>
  let text="";
  // strip scripts/styles
  let clean=html.replace(/<script[\s\S]*?<\/script>/gi,"").replace(/<style[\s\S]*?<\/style>/gi,"");
  const articleM=clean.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i);
  if(articleM){
    text=extractTextFromHtml(articleM[1]);
  }
  if(!text || text.length<200){
    const candidates=["post-content","article-content","story-content","entry-content"];
    for(const cls of candidates){
      const rm=new RegExp(`<[^>]+class=["'][^"']*${cls}[^"']*["'][^>]*>([\\s\\S]*?)<\\/div>`, "i");
      const mm=clean.match(rm);
      if(mm){ const t=extractTextFromHtml(mm[1]); if(t.length>100) {text=t; break;} }
    }
  }
  if(!text || text.length<200){
    const pRe=/<p[^>]*>([\s\S]*?)<\/p>/gi;
    const paras=[];
    let pm; while((pm=pRe.exec(clean))){ const txt=pm[1].replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim(); if(txt.length>40) paras.push(txt); }
    if(paras.length>=2) text=paras.join("\n\n");
  }
  if(title && text.startsWith(title)) text=text.slice(title.length).trim();
  text=text.replace(/\r\n/g,"\n").replace(/[ \t]+/g," ").replace(/\n{3,}/g,"\n\n").trim();

  // images
  const images=[];
  const seenImg=new Set();
  function addImg(u){
    if(!u||u.startsWith("data:")) return;
    if(/(logo|icon|sprite|pixel|tracking|1x1)/i.test(u)) return;
    try{ const abs=new URL(u, url).href; if(!seenImg.has(abs)){ seenImg.add(abs); images.push(abs); } }catch{}
  }
  const ogImgRe=/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)[^"']*["'][^>]*content=["']([^"']+)["']/gi;
  while((lm=ogImgRe.exec(html))) addImg(lm[1]);
  // flipped order
  const ogImgRe2=/<meta[^>]+content=["']([^"']+)["'][^>]*?(?:property|name)=["'](?:og:image|twitter:image)["']/gi;
  while((lm=ogImgRe2.exec(html))) addImg(lm[1]);
  for(const img of jsonLdImages) addImg(img);
  // img tags
  const imgRe=/<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  while((lm=imgRe.exec(clean))){
    const src=lm[1]; if(!src) continue;
    const widthM=lm[0].match(/width=["'](\d+)["']/i);
    if(widthM && parseInt(widthM[1])<200) continue;
    addImg(src);
  }
  // filter
  const filtered=images.filter(u=> !/(logo|avatar|badge)/i.test(u.split("/").pop()||""));
  const finalImages=(filtered.length?filtered:images).slice(0,6);

  // publisher fallback
  if(!publisher){
    const ogSite=html.match(/<meta[^>]+property=["']og:site_name["'][^>]*content=["']([^"']+)["']/i);
    if(ogSite) publisher=ogSite[1].trim();
  }
  if(!publisher) try{ publisher=new URL(url).hostname.replace(/^www\./,""); }catch{ publisher="Unknown"; }

  return {title: (title||"").slice(0,500), content:text, images:finalImages, publishedAt, publisher, wordCount: text.split(/\s+/).filter(Boolean).length };
}
function extractTextFromHtml(fragment){
  let t=fragment;
  t=t.replace(/<br[^>]*>/gi,"\n");
  t=t.replace(/<\/p>/gi,"\n\n").replace(/<\/h[1-4]>/gi,"\n\n").replace(/<\/li>/gi,"\n");
  t=t.replace(/<[^>]+>/g," ");
  t=t.replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">");
  t=t.replace(/\s+/g," ").replace(/\n\s*\n/g,"\n\n").trim();
  return t;
}

// ─────────────────────────────────────────────────────────────────────────────
// Enrichment (fetch publisher pages, pick best)
// ─────────────────────────────────────────────────────────────────────────────
async function extractForLink(url){
  if(!url || url.includes("news.google.com")) return null;
  try{
    const res=await fetchWithRetry(url, {accept:"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"});
    if([403,404,410,429].includes(res.status)) return null;
    const ctype=res.headers.get("content-type")||"";
    if(!ctype.includes("text/html") && !ctype.includes("application/xhtml")) return null;
    const html=await res.text();
    if(html.length<800) return null;
    const data=extractArticle(html, res.url||url);
    data.url=url; data.finalUrl=res.url||url; data.status=res.status;
    return data;
  }catch{ return null; }
}
async function enrichStory(story, maxLinks=3){
  let candidates=[];
  if(story.source==="google_news"){
    const primary=story.linkResolved||story.linkGoogle;
    if(primary) candidates.push({url:primary, publisher:story.publisher||""});
    for(const sub of (story.sublinksResolved||[]).slice(0,maxLinks-1)) candidates.push({url:sub, publisher:""});
  } else if(story.source==="perplexity"){
    for(const l of (story.links||[]).slice(0,maxLinks)) candidates.push({url:l.url, publisher:l.publisher||""});
    if(candidates.length===0 && story.internalUrl) candidates.push({url:story.internalUrl, publisher:"Perplexity"});
  }
  // dedupe
  const seen=new Set(); const uniq=[];
  for(const c of candidates){ const cu=canonicalUrl(c.url); if(cu && !seen.has(cu)){ seen.add(cu); uniq.push(c); } }
  candidates=uniq.slice(0,maxLinks);
  if(candidates.length===0) return story;

  const results=[];
  for(const cand of candidates){
    const r=await extractForLink(cand.url);
    if(r){ r.publisherHint=cand.publisher; results.push(r); }
    await sleep(220);
  }
  if(results.length===0){ story._extractResults=[]; story._fallbackUsed=false; return story; }

  let valid=results.filter(r=> (r.content||"").length >= SCRAPER_LIMITS.minTextChars);
  let best, fallbackUsed=false;
  if(valid.length){ best=valid.reduce((a,b)=> a.content.length > b.content.length ? a : b); fallbackUsed = best!==results[0]; }
  else { best=results.reduce((a,b)=> a.content.length > b.content.length ? a : b); fallbackUsed = results.length>1; }

  story._extractResults=results;
  story._bestExtract=best;
  story._fallbackUsed=fallbackUsed;
  story.contentFrom=best.url||best.finalUrl;
  story.publisherResolved=best.publisher||story.publisher||"";
  let bestImages=best.images||[];
  if(!bestImages.length){
    const all=[]; const seenI=new Set();
    for(const r of results) for(const img of (r.images||[])) if(!seenI.has(img)){ seenI.add(img); all.push(img); }
    bestImages=all;
  }
  if(story.image && !bestImages.includes(story.image)) bestImages.unshift(story.image);
  story.imagesCollected=bestImages;
  story.contentCollected=best.content||"";
  story.wordCount=best.wordCount||0;
  story.publishedAtRefined=best.publishedAt;
  return story;
}

// ─────────────────────────────────────────────────────────────────────────────
// Transform → final data model
// ─────────────────────────────────────────────────────────────────────────────
function storyToItem(story){
  let primary="";
  if(story.source==="google_news") primary=story.linkResolved||story.linkGoogle||"";
  else if(story.source==="perplexity"){
    const links=story.links||[];
    primary=links[0]?.url || story.internalUrl || "";
  }
  if(!primary) primary=story.linkGoogle||story.internalUrl||"";

  const nid=stableId(canonicalUrl(primary)||story.title||"");
  let pubDt=story.publishedAtRefined||story.pubDate||story.publishedAt||new Date();
  if(!(pubDt instanceof Date)){ try{ pubDt=new Date(pubDt);}catch{ pubDt=new Date(); } }
  const cat=normalizeCategory(story.categoryNormalized||story.category||story.categoryRaw||"Other");
  const title=(story.title||story.titleRaw||"Untitled").slice(0,300);
  let caption=(story.description||story.summary||story.caption||"").replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim().slice(0,380);
  let content=(story.contentCollected||story.contentHint||caption||"").trim();
  let images=story.imagesCollected||[];
  if(!images.length && story.image) images=[story.image];
  const seenI=new Set(); images=images.filter(u=> u && u.length>10 && !seenI.has(u) && (seenI.add(u),true)).slice(0,6);

  let linksOut=[];
  if(story.source==="google_news"){
    const all=[];
    if(story.linkResolved) all.push([story.linkResolved, story.publisher||""]);
    for(const sub of (story.sublinksResolved||[])) all.push([sub,""]);
    for(const r of (story._extractResults||[])) all.push([r.url||r.finalUrl||"", r.publisherHint||""]);
    const seenL=new Set();
    for(const [url,pub] of all){
      const cu=canonicalUrl(url); if(!cu||seenL.has(cu)) continue; seenL.add(cu);
      let hasText=false;
      for(const r of (story._extractResults||[])){ if(canonicalUrl(r.url)===cu && (r.content||"").length>=SCRAPER_LIMITS.minTextChars) hasText=true; }
      let host=""; try{ host=new URL(url).hostname.replace(/^www\./,""); }catch{}
      linksOut.push({url, publisher: pub||host, has_full_text:hasText});
    }
  } else if(story.source==="perplexity"){
    for(const l of (story.links||[])){
      if(l.url){
        let host=""; try{ host=new URL(l.url).hostname.replace(/^www\./,"");}catch{}
        linksOut.push({url:l.url, publisher:l.publisher||host, has_full_text:false});
      }
    }
    const contentFrom=story.contentFrom||"";
    for(const l of linksOut) if(canonicalUrl(l.url)===canonicalUrl(contentFrom)) l.has_full_text=true;
    if(!linksOut.length && story.internalUrl) linksOut.push({url:story.internalUrl, publisher:"Perplexity", has_full_text:false});
  }
  if(!linksOut.length && primary){
    let host=""; try{ host=new URL(primary).hostname.replace(/^www\./,"");}catch{}
    linksOut.push({url:primary, publisher:host, has_full_text: !!content});
  }
  if(primary && !linksOut.some(l=> canonicalUrl(l.url)===canonicalUrl(primary))){
    let host=""; try{ host=new URL(primary).hostname.replace(/^www\./,"");}catch{}
    linksOut.unshift({url:primary, publisher:host, has_full_text: !!content});
  }

  const publishedAtIso=pubDt.toISOString();
  return {
    id: nid,
    source: story.source||"unknown",
    category: cat,
    title,
    caption,
    content,
    content_from: story.contentFrom||primary,
    published_at_iso: publishedAtIso,
    published_gregorian: formatGregorian(pubDt),
    published_jalali: formatJalali(pubDt),
    images,
    links: linksOut,
    primary_link: primary,
    scraped_at: new Date().toISOString(),
    _word_count: content.split(/\s+/).filter(Boolean).length,
    _fallback_used: !!story._fallbackUsed,
    ...(story._also_in ? {_also_in: story._also_in} : {}),
  };
}
function dedupeItems(items){
  const byUrl={};
  for(const it of items){
    const cu=canonicalUrl(it.primary_link);
    if(byUrl[cu]){
      const ex=byUrl[cu];
      const seen=new Set(ex.links.map(l=>canonicalUrl(l.url)));
      for(const l of it.links) if(!seen.has(canonicalUrl(l.url))){ ex.links.push(l); seen.add(canonicalUrl(l.url)); }
      if((it.content||"").length > (ex.content||"").length){ ex.content=it.content; ex.content_from=it.content_from; if(it.images?.length) ex.images=it.images; }
    } else byUrl[cu]=it;
  }
  let deduped=Object.values(byUrl);
  const merged=[]; const used=Array(deduped.length).fill(false);
  for(let i=0;i<deduped.length;i++){
    if(used[i]) continue;
    const group=[deduped[i]]; used[i]=true;
    for(let j=i+1;j<deduped.length;j++){
      if(used[j]) continue;
      if(titleSimilarity(deduped[i].title, deduped[j].title) >= 0.72){ group.push(deduped[j]); used[j]=true; }
    }
    if(group.length===1) merged.push(group[0]);
    else{
      const base=group[0];
      for(let k=1;k<group.length;k++){
        const other=group[k];
        const seen=new Set(base.links.map(l=>canonicalUrl(l.url)));
        for(const l of other.links) if(!seen.has(canonicalUrl(l.url))){ base.links.push(l); seen.add(canonicalUrl(l.url)); }
        if(other.category!==base.category){ (base._also_in||(base._also_in=[])).push(other.category); }
        if((other.content||"").length > (base.content||"").length){ base.content=other.content; base.content_from=other.content_from; }
      }
      merged.push(base);
    }
  }
  return merged;
}

// ─────────────────────────────────────────────────────────────────────────────
// Demo items (used when live fetch fails or is_demo=true)
// ─────────────────────────────────────────────────────────────────────────────
function demoItems(){
  const now=new Date();
  const samples=[
    {source:"google_news", category:"Technology", title:"WirTech unveils new open-source AI accelerator for edge devices", caption:"The new WirTech EdgeCore chip promises 4× efficiency gains for on-device inference.", content:"WirTech today announced EdgeCore, a fully open-source AI accelerator designed for edge computing. The chip, built on a 5-nanometer process, delivers up to 12 TOPS while consuming just 3 watts. Early benchmarks show a 4× improvement over previous generation hardware on common vision models. The company is releasing schematics, firmware and a PyTorch backend under MIT license. Developers can preorder the devkit for $79, with shipments starting in January.\n\nEdgeCore supports quantized INT8 and FP16 inference, and WirTech claims it can run Llama-3-8B at 18 tokens per second on-device.", images:["https://images.unsplash.com/photo-1518770660439-4636190af475?w=1200&q=80","https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=800&q=80"], primaryLink:"https://example.com/wirtech-edgecore-launch", links:[{url:"https://example.com/wirtech-edgecore-launch",publisher:"WirTech Blog",has_full_text:true},{url:"https://techcrunch.com/2026/12/03/wirtech-edgecore",publisher:"TechCrunch",has_full_text:false}], pubHoursAgo:1},
    {source:"perplexity", category:"Science", title:"NASA confirms water ice in permanently shadowed lunar crater", caption:"A new radar study finds up to 30% ice concentration, boosting plans for a lunar base.", content:"NASA scientists analyzing data from the Lunar Trailblazer mission have confirmed substantial water ice deposits in a permanently shadowed crater near the lunar south pole. The ice concentration reaches 30% by volume in some regions, far higher than previous estimates.\n\nThe discovery strengthens the case for in-situ resource utilization for future Artemis missions.", images:["https://images.unsplash.com/photo-1446776877081-d282a0f896e2?w=1200&q=80"], primaryLink:"https://www.nasa.gov/moon-ice-discovery-2026", links:[{url:"https://www.nasa.gov/moon-ice-discovery-2026",publisher:"NASA",has_full_text:true}], pubHoursAgo:3},
    {source:"google_news", category:"Business", title:"Global markets rally as inflation cools to 2.1% in November", caption:"S&P 500 gains 2.3% after softer CPI print; European indices follow.", content:"Global equity markets rallied sharply on Wednesday after U.S. inflation eased to 2.1% year-over-year in November. The S&P 500 rose 2.3%, while the Nasdaq added 3.1%. Bonds also rallied, with the 10-year Treasury yield falling to 3.9%.", images:["https://images.unsplash.com/photo-1611974789855-9c2a0a7236a3?w=1200&q=80"], primaryLink:"https://www.reuters.com/markets-rally-inflation-2026-12-03", links:[{url:"https://www.reuters.com/markets-rally-inflation-2026-12-03",publisher:"Reuters",has_full_text:true}], pubHoursAgo:2},
    {source:"google_news", category:"World", title:"Historic climate accord sets 2040 net-zero target for shipping", caption:"175 nations agree to halve maritime emissions by 2035 and reach net-zero by 2040.", content:"Delegates from 175 nations have agreed on the first binding global targets for shipping emissions, committing to cut greenhouse gases from the sector by 50% by 2035 and to net-zero by 2040.", images:["https://images.unsplash.com/photo-1494412651409-8963ce7935b4?w=1200&q=80"], primaryLink:"https://www.theguardian.com/environment/shipping-climate-accord-2026", links:[{url:"https://www.theguardian.com/environment/shipping-climate-accord-2026",publisher:"The Guardian",has_full_text:true}], pubHoursAgo:5},
    {source:"perplexity", category:"Health", title:"New CRISPR therapy restores vision in 12 patients with rare blindness", caption:"Phase 2 trial reports 92% improvement; FDA review expected next year.", content:"A CRISPR-based gene-editing therapy has restored functional vision in 12 patients with Leber congenital amaurosis, a rare inherited blindness. In the Phase 2 trial, 11 of 12 participants showed measurable improvement.", images:["https://images.unsplash.com/photo-1576091160550-2173dba999ef?w=1200&q=80"], primaryLink:"https://www.nature.com/articles/crispr-vision-therapy-2026", links:[{url:"https://www.nature.com/articles/crispr-vision-therapy-2026",publisher:"Nature",has_full_text:true}], pubHoursAgo:7},
    {source:"google_news", category:"Sports", title:"Underdog team clinches championship in overtime thriller", caption:"A last-second three-pointer seals a historic win before 18,000 fans.", content:"In one of the most dramatic finals in recent memory, the underdog Riverside Ravens defeated the defending champions 98–96 in overtime. Rookie guard Maya Chen sank a contested three-pointer with 0.8 seconds left.", images:["https://images.unsplash.com/photo-1461896836934-ffe607ba8211?w=1200&q=80"], primaryLink:"https://www.espn.com/nba/ravens-championship-overtime-2026", links:[{url:"https://www.espn.com/nba/ravens-championship-overtime-2026",publisher:"ESPN",has_full_text:true}], pubHoursAgo:4},
    {source:"perplexity", category:"Entertainment", title:"Studio announces practical-effects epic filmed without green screens", caption:"Director pledges 90% in-camera effects for upcoming sci-fi saga.", content:"A major studio has announced an ambitious sci-fi epic that will be shot with 90% practical effects and no green screens. The film, shooting in Iceland and New Zealand, will rely on large-scale miniatures.", images:["https://images.unsplash.com/photo-1485846234645-a62644f84728?w=1200&q=80"], primaryLink:"https://variety.com/film/practical-effects-epic-no-greenscreen-2026", links:[{url:"https://variety.com/film/practical-effects-epic-no-greenscreen-2026",publisher:"Variety",has_full_text:true}], pubHoursAgo:6},
    {source:"google_news", category:"Politics", title:"Senate passes sweeping data-privacy bill with bipartisan support", caption:"New law sets opt-in consent and limits on algorithmic targeting.", content:"The Senate passed a comprehensive data-privacy bill late Tuesday by a 68–32 vote, establishing a national standard for consent, data minimization and curbs on targeted advertising to minors.", images:["https://images.unsplash.com/photo-1529107386315-e1a2ed48a620?w=1200&q=80"], primaryLink:"https://www.washingtonpost.com/politics/senate-privacy-bill-2026", links:[{url:"https://www.washingtonpost.com/politics/senate-privacy-bill-2026",publisher:"Washington Post",has_full_text:true}], pubHoursAgo:8},
    {source:"google_news", category:"Other", title:"City opens first fully autonomous public library", caption:"Robots shelve books and AI librarians answer questions in 12 languages.", content:"The city of Aarhus has opened the world's first fully autonomous public library, where robots handle shelving and an AI assistant answers reference questions in 12 languages.", images:["https://images.unsplash.com/photo-1481627834876-b7833e8f5570?w=1200&q=80"], primaryLink:"https://www.bbc.com/news/autonomous-library-aarhus-2026", links:[{url:"https://www.bbc.com/news/autonomous-library-aarhus-2026",publisher:"BBC",has_full_text:true}], pubHoursAgo:12},
    {source:"perplexity", category:"Technology", title:"Open model matches GPT-4 on reasoning at 10% of the compute", caption:"Researchers credit new training curriculum and synthetic data filtering.", content:"A new open-weights model with 27 billion parameters has matched GPT-4 on reasoning benchmarks while using a tenth of the training compute, according to a paper from researchers in Zurich and Toronto.", images:["https://images.unsplash.com/photo-1677442136019-21780ecad995?w=1200&q=80"], primaryLink:"https://arxiv.org/abs/2612.00001", links:[{url:"https://arxiv.org/abs/2612.00001",publisher:"arXiv",has_full_text:true}], pubHoursAgo:9},
  ];
  return samples.map(s=>{
    const pub=new Date(now.getTime() - s.pubHoursAgo*3600000 - Math.floor(Math.random()*50)*60000);
    return {
      id: stableId(canonicalUrl(s.primaryLink)),
      source: s.source,
      category: s.category,
      title: s.title,
      caption: s.caption,
      content: s.content,
      content_from: s.primaryLink,
      published_at_iso: pub.toISOString(),
      published_gregorian: formatGregorian(pub),
      published_jalali: formatJalali(pub),
      images: s.images,
      links: s.links,
      primary_link: s.primaryLink,
      scraped_at: now.toISOString(),
      _word_count: s.content.split(/\s+/).length,
      _fallback_used: false,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline (fetch → enrich → transform → dedupe)
// ─────────────────────────────────────────────────────────────────────────────
async function buildNews(){
  const start=Date.now();
  let isDemo=false;
  let rawGoogle=[], rawPplx=[];

  // Fetch both sources in parallel
  const [gRes, pRes]=await Promise.allSettled([fetchGoogleNews(), fetchPerplexity()]);
  if(gRes.status==="fulfilled") rawGoogle=gRes.value||[];
  else console.log("[build] google failed:", gRes.reason?.message);
  if(pRes.status==="fulfilled") rawPplx=pRes.value||[];
  else console.log("[build] pplx failed:", pRes.reason?.message);

  console.log(`[build] raw: google=${rawGoogle.length} pplx=${rawPplx.length}`);

  if(rawGoogle.length===0 && rawPplx.length===0){
    console.log("[build] both empty → demo fallback");
    isDemo=true;
    const items=dedupeItems(demoItems()).sort((a,b)=> new Date(b.published_at_iso)-new Date(a.published_at_iso));
    return finalize(items, isDemo, start, {google:0, pplx:0});
  }

  // Cap per category before enrichment to respect subrequest budget
  let allRaw=[...rawGoogle, ...rawPplx];
  // Group by category, keep most recent per category
  const byCat={};
  for(const s of allRaw){ const c=s.categoryNormalized||s.category||"Other"; (byCat[c]||(byCat[c]=[])).push(s); }
  let capped=[];
  for(const [cat, arr] of Object.entries(byCat)){
    arr.sort((a,b)=> (b.pubDate||b.pubDate||0) - (a.pubDate||a.pubDate||0));
    capped.push(...arr.slice(0, SCRAPER_LIMITS.maxPerCategory));
  }
  // If still over total cap, keep newest globally
  capped.sort((a,b)=> (b.pubDate||0)-(a.pubDate||0));
  capped=capped.slice(0, SCRAPER_LIMITS.maxTotal);

  // Enrich (limited to maxArticleFetches)
  const toEnrich=capped.slice(0, SCRAPER_LIMITS.maxArticleFetches);
  const rest=capped.slice(SCRAPER_LIMITS.maxArticleFetches);
  // Mark rest as not enriched
  for(const s of rest){ s.contentCollected=s.description||s.summary||""; s.imagesCollected=s.image?[s.image]:[]; s._fallbackUsed=false; }

  console.log(`[build] enriching ${toEnrich.length} stories`);
  const enriched=[];
  const tasks=toEnrich.map((s,i)=> async ()=>{
    try{
      const e=await enrichStory(s);
      enriched[i]=e;
      if(i%8===0) console.log(`[enrich] ${i+1}/${toEnrich.length} done`);
    }catch(e){ console.log(`[enrich] ${s.title?.slice(0,40)} error: ${e.message}`); enriched[i]=s; }
  });
  await poolAll(tasks, SCRAPER_LIMITS.concurrency);
  // add untouched rest
  for(const s of rest) enriched.push(s);

  // Transform
  let items=[];
  for(const s of enriched){
    try{ items.push(storyToItem(s)); }catch(e){ console.log(`[transform] skip: ${e.message}`); }
  }
  items=dedupeItems(items);
  items.sort((a,b)=> new Date(b.published_at_iso)-new Date(a.published_at_iso));
  if(items.length>SCRAPER_LIMITS.maxTotal) items=items.slice(0,SCRAPER_LIMITS.maxTotal);

  console.log(`[build] final ${items.length} items`);
  return finalize(items, isDemo, start, {google: rawGoogle.length, pplx: rawPplx.length});
}
function finalize(items, isDemo, start, rawCounts){
  const now=new Date();
  // Jalali checks
  const checks=[];
  for(const [[gy,gm,gd], exp] of [[[2026,3,21],"1405/01/01"],[[2026,12,3],"1405/09/12"],[[2024,3,20],"1403/01/01"]]){
    try{ const [jy,jm,jd]=gregorianToJalali(gy,gm,gd); const got=`${String(jy).padStart(4,"0")}/${String(jm).padStart(2,"0")}/${String(jd).padStart(2,"0")}`; checks.push({gregorian:`${gy}-${String(gm).padStart(2,"0")}-${String(gd).padStart(2,"0")}`, expected:exp, got, ok: got===exp}); }catch(e){ checks.push({gregorian:`${gy}-${gm}-${gd}`, expected:exp, got:"error", ok:false}); }
  }
  const stats={
    total: items.length,
    with_image: items.filter(x=> x.images?.length).length,
    with_text: items.filter(x=> (x.content||"").length>=SCRAPER_LIMITS.minTextChars).length,
    fallback_used: items.filter(x=> x._fallback_used).length,
    by_source: {},
    by_category: {},
    raw: rawCounts,
  };
  for(const it of items){ stats.by_source[it.source]=(stats.by_source[it.source]||0)+1; stats.by_category[it.category]=(stats.by_category[it.category]||0)+1; }
  return {
    meta:{
      generated_at: now.toISOString(),
      generated_at_gregorian: formatGregorian(now),
      generated_at_jalali: formatJalali(now),
      version:"1.0.0",
      brand:"WirTech",
      sources:["google_news","perplexity"],
      is_demo: isDemo,
      config:{google_news:{hl:GOOGLE_NEWS_CONFIG.hl, gl:GOOGLE_NEWS_CONFIG.gl, ceid:GOOGLE_NEWS_CONFIG.ceid}, jalali_tz:"Asia/Tehran"},
      stats,
      jalali_checks: checks,
      elapsed_sec: ((Date.now()-start)/1000).toFixed(2),
    },
    categories: SHARED_CATEGORIES,
    items,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cache layer (Cache API + KV)
// ─────────────────────────────────────────────────────────────────────────────
async function getCached(env){
  // Try KV first (faster than Cache API for cold start if bound)
  if(env && env.WIRTECH_KV){
    try{
      const kvVal=await env.WIRTECH_KV.get("news.json", "json");
      if(kvVal && kvVal.meta && kvVal.items) return {data:kvVal, source:"kv"};
    }catch{}
  }
  try{
    const cache=await caches.open("wirtech");
    const res=await cache.match(CACHE_KEY);
    if(res){
      const data=await res.json();
      // Check staleness
      const ageSec=(Date.now() - new Date(data.meta.generated_at).getTime())/1000;
      return {data, source:"cache", ageSec, response: res};
    }
  }catch{}
  return null;
}
async function putCache(data, env){
  const res=new Response(JSON.stringify(data), {headers:{
    "content-type":"application/json; charset=utf-8",
    "cache-control":`public, max-age=${CACHE_TTL_SEC}, stale-while-revalidate=${STALE_TTL_SEC}`,
    "x-wirtech-generated": data.meta.generated_at,
  }});
  try{
    const cache=await caches.open("wirtech");
    await cache.put(CACHE_KEY, res.clone());
  }catch(e){ console.log("[cache] put cache failed", e.message); }
  if(env && env.WIRTECH_KV){
    try{ await env.WIRTECH_KV.put("news.json", JSON.stringify(data), {expirationTtl: CACHE_TTL_SEC + STALE_TTL_SEC}); }catch(e){ console.log("[cache] KV put failed", e.message); }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML page (inline — mirrors Deliverable A UI)
// ─────────────────────────────────────────────────────────────────────────────
function htmlPage(data){
  // We embed the data as JSON for instant render + fetch fallback
  const embedded=JSON.stringify(data).replace(/</g,"\\u003c");
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>WirTech — World News, Curated</title>
<meta name="description" content="WirTech aggregates Google News and Perplexity Discover — Gregorian & Jalali dates, full-text reader, source attribution."/>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&family=Fragment+Mono&family=Newsreader:opsz,wght@6..72,400;6..72,700&display=swap" rel="stylesheet">
<style>
/* WirTech — elegant, fully responsive news design
   - Horizontal category bar (scrollable, snap)
   - 100% responsive: 360px → 1440px
   - No layout break on any screen
*/

:root{
  --bg: oklch(0.985 0.005 106);
  --bg-soft: oklch(0.97 0.006 106);
  --card: white;
  --card-hover: oklch(0.99 0.005 106);
  --text: oklch(0.18 0.02 260);
  --muted: oklch(0.55 0.02 260);
  --muted-2: oklch(0.68 0.015 260);
  --border: oklch(0.92 0.01 260);
  --border-strong: oklch(0.88 0.015 260);
  --accent: oklch(0.68 0.18 235);
  --accent-soft: oklch(0.96 0.02 235);
  --hero: oklch(0.12 0.03 260);
  --hero-text: white;
  --radius: 16px;
  --radius-lg: 22px;
  --shadow: 0 2px 24px oklch(0 0 0 / 0.06), 0 1px 4px oklch(0 0 0 / 0.06);
  --shadow-lg: 0 12px 40px oklch(0 0 0 / 0.12), 0 2px 8px oklch(0 0 0 / 0.08);
  --font-sans: "Instrument Sans", ui-sans-serif, system-ui, -apple-system, sans-serif;
  --font-serif: "Newsreader", ui-serif, Georgia, serif;
  --font-mono: "Fragment Mono", ui-monospace, monospace;
}
[data-theme="dark"]{
  --bg: oklch(0.14 0.015 260);
  --bg-soft: oklch(0.17 0.015 260);
  --card: oklch(0.20 0.015 260);
  --card-hover: oklch(0.23 0.015 260);
  --text: oklch(0.96 0.01 260);
  --muted: oklch(0.72 0.02 260);
  --muted-2: oklch(0.60 0.015 260);
  --border: oklch(0.26 0.015 260);
  --border-strong: oklch(0.30 0.015 260);
  --accent: oklch(0.70 0.16 235);
  --accent-soft: oklch(0.22 0.04 235);
  --hero: oklch(0.10 0.02 260);
  --shadow: 0 2px 24px oklch(0 0 0 / 0.35), 0 1px 4px oklch(0 0 0 / 0.35);
  --shadow-lg: 0 16px 48px oklch(0 0 0 / 0.5);
}

*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0; font-family:var(--font-sans); background:var(--bg); color:var(--text); line-height:1.5; -webkit-font-smoothing:antialiased; overflow-x:hidden}
a{color:inherit}
img{max-width:100%; display:block}
button{font:inherit}

/* ── Topbar ── */
.topbar{position:sticky; top:0; z-index:20; backdrop-filter:blur(12px) saturate(1.4); background:color-mix(in oklch, var(--bg) 86%, transparent); border-bottom:1px solid var(--border)}
.topbar-inner{max-width:1280px; margin:0 auto; display:flex; align-items:center; gap:16px; padding:12px 18px; flex-wrap:wrap}
.logo{display:flex; align-items:center; gap:10px; text-decoration:none; font-weight:700; flex-shrink:0}
.logo-text{font-size:22px; letter-spacing:-0.02em}
.logo-text b{font-weight:800}
.logo-tag{font-family:var(--font-mono); font-size:10px; letter-spacing:0.12em; background:var(--text); color:var(--bg); padding:3px 6px; border-radius:6px}
.topbar-center{flex:1; display:flex; justify-content:center; min-width:180px}
.search-wrap{width:min(520px,100%); display:flex; align-items:center; gap:8px; background:var(--card); border:1px solid var(--border); border-radius:999px; padding:8px 14px; box-shadow:0 1px 6px oklch(0 0 0 / 0.05)}
.search-wrap:focus-within{border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-soft)}
.search-wrap input{flex:1; border:0; outline:0; background:transparent; color:var(--text); font-size:14px; min-width:0}
.search-wrap kbd{font-family:var(--font-mono); font-size:11px; background:var(--bg-soft); border:1px solid var(--border); padding:2px 6px; border-radius:6px; color:var(--muted)}
.topbar-actions{display:flex; align-items:center; gap:8px; flex-shrink:0}
.source-filter{display:flex; gap:6px; flex-wrap:wrap}
.chip{display:inline-flex; align-items:center; gap:6px; padding:7px 12px; border-radius:999px; border:1px solid var(--border); background:var(--card); font-size:13px; font-weight:600; cursor:pointer; transition:all .15s; white-space:nowrap}
.chip.active{background:var(--text); color:var(--bg); border-color:var(--text)}
.chip .dot{width:8px; height:8px; border-radius:50%; flex-shrink:0}
.dot.google{background:#4285f4}
.dot.perplexity{background:#00d1ff}
.icon-btn{width:38px; height:38px; border-radius:999px; border:1px solid var(--border); background:var(--card); display:grid; place-items:center; cursor:pointer; flex-shrink:0}
.icon-moon{display:none}
[data-theme="dark"] .icon-sun{display:none}
[data-theme="dark"] .icon-moon{display:block}

/* ── Subheader ── */
.subheader{border-bottom:1px solid var(--border); background:var(--bg-soft)}
.subheader-inner{max-width:1280px; margin:0 auto; padding:8px 18px; display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; font-size:13px; color:var(--muted)}
.meta-left{display:flex; gap:8px; flex-wrap:wrap; align-items:center}
.meta-right{display:flex; gap:6px; align-items:center; flex-wrap:wrap}
.meta-pill{background:var(--card); border:1px solid var(--border); padding:4px 10px; border-radius:999px; font-family:var(--font-mono); font-size:12px; white-space:nowrap}
.meta-pill.muted{color:var(--muted)}
.live-dot{width:8px; height:8px; background:#16a34a; border-radius:50%; display:inline-block; box-shadow:0 0 0 4px oklch(0.7 0.15 145 / 0.2); animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.6}}
.sep{opacity:.3; margin:0 6px}

/* ── Horizontal category bar ── */
.category-bar{position:sticky; top:60px; z-index:15; background:var(--card); border-bottom:1px solid var(--border); box-shadow:0 1px 8px oklch(0 0 0 / 0.04)}
.category-bar-inner{max-width:1280px; margin:0 auto; display:flex; align-items:center; gap:12px; padding:10px 18px}
.category-bar-label{font-family:var(--font-mono); font-size:11px; letter-spacing:0.12em; text-transform:uppercase; color:var(--muted); font-weight:700; white-space:nowrap; flex-shrink:0}
.cat-nav-horizontal{display:flex; gap:8px; overflow-x:auto; scrollbar-width:none; -webkit-overflow-scrolling:touch; scroll-snap-type:x proximity; flex:1; padding-bottom:2px}
.cat-nav-horizontal::-webkit-scrollbar{display:none}
.cat-btn{display:inline-flex; align-items:center; gap:6px; padding:8px 14px; border-radius:999px; border:1px solid var(--border); background:var(--bg-soft); cursor:pointer; font-weight:700; font-size:13px; color:var(--text); transition:all .18s; white-space:nowrap; scroll-snap-align:start; flex-shrink:0}
.cat-btn:hover{border-color:var(--border-strong); transform:translateY(-1px)}
.cat-btn.active{background:var(--text); color:var(--bg); border-color:var(--text); box-shadow:0 2px 8px oklch(0 0 0 / 0.15)}
.cat-btn .count{font-family:var(--font-mono); font-size:11px; background:var(--card); color:var(--muted); padding:2px 7px; border-radius:999px; min-width:20px; text-align:center; border:1px solid var(--border)}
.cat-btn.active .count{background:var(--bg); color:var(--text); border-color:transparent}

/* ── Main container (single-column, max-width) ── */
.main-container{max-width:1280px; margin:0 auto; padding:18px; min-width:0}

/* ── Hero ── */
.hero{background:var(--hero); color:var(--hero-text); border-radius:var(--radius-lg); overflow:hidden; display:grid; grid-template-columns:1.15fr 0.85fr; min-height:360px; box-shadow:var(--shadow-lg); margin-bottom:20px}
.hero-media{position:relative; overflow:hidden; background:#111}
.hero-media img{width:100%; height:100%; object-fit:cover; min-height:360px}
.hero-media::after{content:""; position:absolute; inset:0; background:linear-gradient(90deg, transparent 45%, oklch(0 0 0 / 0.38))}
.hero-badge{position:absolute; top:14px; left:14px; z-index:1; background:white; color:#111; font-family:var(--font-mono); font-size:11px; font-weight:700; padding:6px 10px; border-radius:999px; letter-spacing:0.08em}
.hero-body{padding:26px; display:flex; flex-direction:column; gap:12px}
.hero-kicker{display:flex; gap:8px; align-items:center; flex-wrap:wrap}
.hero-title{font-family:var(--font-serif); font-size:30px; line-height:1.08; font-weight:700; letter-spacing:-0.02em; margin:0; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden}
.hero-caption{opacity:.86; font-size:14px; line-height:1.6; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden}
.hero-meta{margin-top:auto; display:flex; gap:8px; flex-wrap:wrap; align-items:center; font-family:var(--font-mono); font-size:11px; opacity:.8}
.hero-cta{margin-top:8px; align-self:flex-start; background:white; color:#111; border:0; padding:10px 18px; border-radius:999px; font-weight:800; font-size:13px; cursor:pointer; transition:transform .15s}
.hero-cta:hover{transform:translateY(-1px)}

/* ── Sections & buckets ── */
.section{margin-top:22px}
.section-head{display:flex; align-items:baseline; justify-content:space-between; gap:12px; margin-bottom:12px; padding-bottom:10px; border-bottom:1px solid var(--border)}
.section-title{font-family:var(--font-serif); font-size:22px; font-weight:700; letter-spacing:-0.02em; margin:0}
.section-count{font-family:var(--font-mono); font-size:12px; color:var(--muted)}
.bucket{margin-top:16px}
.bucket-title{font-family:var(--font-mono); font-size:11px; letter-spacing:0.12em; color:var(--muted); margin:0 0 10px 2px; text-transform:uppercase}
.grid{display:grid; grid-template-columns:repeat(3, 1fr); gap:16px}

/* ── Card (full-text aware) ── */
.card{background:var(--card); border:1px solid var(--border); border-radius:var(--radius); overflow:hidden; display:flex; flex-direction:column; box-shadow:var(--shadow); transition:transform .16s, box-shadow .16s, border-color .16s; cursor:pointer}
.card:hover{transform:translateY(-3px); box-shadow:var(--shadow-lg); border-color:var(--border-strong); background:var(--card-hover)}
.card-media{position:relative; aspect-ratio:16/9.5; overflow:hidden; background:var(--bg-soft)}
.card-media img{width:100%; height:100%; object-fit:cover; transition:transform .4s}
.card:hover .card-media img{transform:scale(1.04)}
.card-media .img-fallback{width:100%; height:100%; display:grid; place-items:center; font-family:var(--font-mono); font-size:12px; color:var(--muted-2); background:linear-gradient(135deg, var(--bg-soft), var(--border))}
.badge{display:inline-flex; align-items:center; gap:6px; font-family:var(--font-mono); font-size:10px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; padding:5px 8px; border-radius:999px; border:1px solid var(--border); background:var(--card)}
.badge.google{border-color:#4285f4; color:#1a56db; background:#eef4ff}
.badge.perplexity{border-color:#00b8db; color:#0e6b7a; background:#e6fbff}
[data-theme="dark"] .badge.google{background:#0f1e3a; color:#8cb4ff; border-color:#2a4a8a}
[data-theme="dark"] .badge.perplexity{background:#0a2328; color:#6ee7ff; border-color:#115a64}
.badge.category{background:var(--text); color:var(--bg); border-color:var(--text)}
.card-badges{position:absolute; top:10px; left:10px; display:flex; gap:6px; z-index:1; flex-wrap:wrap; max-width:92%}
.card-body{padding:14px 14px 12px; display:flex; flex-direction:column; gap:8px; flex:1}
.card-title{font-family:var(--font-serif); font-size:17px; line-height:1.25; font-weight:700; letter-spacing:-0.01em; margin:0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden}
.card-caption{color:var(--muted); font-size:13px; line-height:1.55; margin:0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden}
.card-excerpt{color:var(--text); opacity:.88; font-size:13px; line-height:1.6; margin:0; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; background:var(--bg-soft); border:1px dashed var(--border); border-radius:10px; padding:8px 10px}
.card-excerpt-label{font-family:var(--font-mono); font-size:10px; letter-spacing:0.08em; text-transform:uppercase; color:var(--muted); margin-bottom:4px}
.card-meta{margin-top:auto; padding-top:10px; border-top:1px dashed var(--border); display:flex; flex-direction:column; gap:6px; font-family:var(--font-mono); font-size:11px; color:var(--muted)}
.card-links{font-size:11px; color:var(--muted-2); white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.card-actions{display:flex; gap:6px; margin-top:6px}
.btn-small{flex:1; padding:9px 10px; border-radius:999px; border:1px solid var(--border); background:var(--bg-soft); font-size:12px; font-weight:700; cursor:pointer; text-align:center; text-decoration:none; display:inline-flex; align-items:center; justify-content:center; gap:4px}
.btn-small.primary{background:var(--text); color:var(--bg); border-color:var(--text)}

/* ── Info bar (replaces sidebar) ── */
.info-bar{margin-top:28px; background:var(--card); border:1px solid var(--border); border-radius:var(--radius-lg); padding:18px; box-shadow:var(--shadow)}
.info-bar-inner{display:flex; justify-content:space-between; gap:16px; flex-wrap:wrap; align-items:flex-start}
.info-bar .foot-title{font-weight:800; color:var(--text); margin-bottom:6px}
.info-bar p{font-size:13px; color:var(--muted); line-height:1.6; margin:0; max-width:720px}
.info-link{font-weight:700; color:var(--accent); text-decoration:none; white-space:nowrap; background:var(--accent-soft); border:1px solid var(--border); padding:8px 12px; border-radius:999px; font-size:13px}

/* ── Empty ── */
.empty{background:var(--card); border:1px dashed var(--border); border-radius:var(--radius-lg); padding:48px 24px; text-align:center; color:var(--muted)}
.empty.hidden{display:none}
.empty-icon{font-size:32px; margin-bottom:8px}

/* ── Reader modal ── */
.reader{position:fixed; inset:0; z-index:40; display:none}
.reader.open{display:block}
.reader-backdrop{position:absolute; inset:0; background:oklch(0 0 0 / 0.56); backdrop-filter:blur(6px)}
.reader-panel{position:absolute; left:50%; top:50%; transform:translate(-50%, -50%); width:min(860px, 92vw); max-height:86vh; overflow:auto; background:var(--card); border:1px solid var(--border); border-radius:22px; box-shadow:var(--shadow-lg); padding:18px}
.reader-close{position:absolute; top:12px; right:12px; z-index:2}
.reader-head{padding:6px 36px 8px 6px}
.reader-badges{display:flex; gap:8px; margin-bottom:10px; flex-wrap:wrap}
.reader-head h1{font-family:var(--font-serif); font-size:26px; line-height:1.15; margin:0; letter-spacing:-0.02em}
.reader-meta{margin-top:10px; display:flex; gap:8px; flex-wrap:wrap; font-family:var(--font-mono); font-size:12px; color:var(--muted)}
.reader-figure{margin:16px 0 0; border-radius:14px; overflow:hidden; border:1px solid var(--border)}
.reader-figure img{width:100%; max-height:440px; object-fit:cover}
.reader-figure figcaption{padding:8px 12px; font-size:12px; color:var(--muted); background:var(--bg-soft)}
.reader-gallery{display:flex; gap:8px; overflow:auto; padding:10px 0; scrollbar-width:thin}
.reader-gallery img{width:160px; height:106px; object-fit:cover; border-radius:10px; border:1px solid var(--border); flex:0 0 auto}
.reader-content{margin-top:14px; font-family:var(--font-serif); font-size:17px; line-height:1.78; color:var(--text); white-space:pre-wrap; word-break:break-word}
.reader-content-full-label{font-family:var(--font-mono); font-size:11px; letter-spacing:0.1em; text-transform:uppercase; color:var(--muted); margin-bottom:8px; display:flex; gap:8px; align-items:center}
.reader-content-full-label span{width:24px; height:2px; background:var(--accent); border-radius:2px}
.reader-links{margin-top:18px; padding-top:14px; border-top:1px solid var(--border); display:flex; flex-direction:column; gap:8px}
.reader-links h3{font-family:var(--font-mono); font-size:11px; letter-spacing:0.1em; text-transform:uppercase; color:var(--muted); margin:0}
.source-link{display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 12px; border-radius:12px; border:1px solid var(--border); background:var(--bg-soft); text-decoration:none; font-size:13px}
.source-link small{color:var(--muted); font-family:var(--font-mono); font-size:11px; word-break:break-all}
.source-link .has-text{font-size:11px; background:#16a34a; color:white; padding:3px 7px; border-radius:999px; white-space:nowrap}

/* ── Footer ── */
.footer{border-top:1px solid var(--border); margin-top:24px; background:var(--bg-soft)}
.footer-inner{max-width:1280px; margin:0 auto; padding:14px 18px; display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; font-size:13px; color:var(--muted)}
.footer-brand b{color:var(--text)}
.footer-links{display:flex; gap:14px; flex-wrap:wrap}
.footer-links a{color:var(--text); font-weight:600; text-decoration:none}

/* ══ Responsive ══ */
@media (max-width: 1024px){
  .grid{grid-template-columns:repeat(2, 1fr); gap:14px}
  .hero{grid-template-columns:1fr}
  .hero-media img{min-height:280px}
  .main-container{padding:14px}
}
@media (max-width: 860px){
  .topbar-inner{gap:10px; padding:10px 14px}
  .topbar-center{order:3; flex-basis:100%; min-width:unset}
  .search-wrap{width:100%}
  .category-bar{top:56px}
  .category-bar-inner{padding:8px 14px}
  .hero-title{font-size:24px}
  .hero-body{padding:18px}
  .hero-media img{min-height:220px}
  .reader-panel{width:96vw; padding:14px; border-radius:16px}
  .reader-head h1{font-size:22px}
}
@media (max-width: 640px){
  .topbar-inner{padding:10px 12px}
  .logo-text{font-size:19px}
  .subheader-inner{padding:6px 12px; font-size:12px}
  .hide-mobile{display:none !important}
  .kbd-shortcut{display:none}
  .chip{padding:6px 10px; font-size:12px}
  .category-bar-inner{gap:8px}
  .grid{grid-template-columns:1fr; gap:12px}
  .section-title{font-size:19px}
  .card-title{font-size:16px}
  .card-body{padding:12px}
  .main-container{padding:12px}
  .info-bar{padding:14px}
  .info-bar-inner{flex-direction:column}
  .footer-inner{padding:10px 12px}
  .reader-panel{max-height:92vh}
  .reader-content{font-size:16px}
}
@media (max-width: 380px){
  .topbar-actions{gap:6px}
  .chip{padding:5px 8px; font-size:11px}
  .hero-title{font-size:20px}
}
/* Motion */
@media (prefers-reduced-motion: no-preference){
  .card{animation:fadeIn .35s ease both}
  @keyframes fadeIn{from{opacity:0; transform:translateY(6px)} to{opacity:1; transform:translateY(0)}}
}

</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="logo" href="/"><svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="10" fill="var(--accent)"/><path d="M9 11.5 14.2 24.5 18 16.2 21.8 24.5 27 11.5 24.2 11.5 21.8 18.6 18 10.2 14.2 18.6 11.8 11.5Z" fill="white"/></svg><span class="logo-text"><b>Wir</b>Tech</span><span class="logo-tag">NEWS</span></a>
    <div class="topbar-center"><div class="search-wrap"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20 15.5 15.5"/></svg><input id="searchInput" type="search" placeholder="Search headlines, topics, publishers…" autocomplete="off"/><kbd>/</kbd></div></div>
    <div class="topbar-actions">
      <div class="source-filter" role="group" aria-label="Source filter">
        <button data-source="all" class="chip active">All</button>
        <button data-source="google_news" class="chip"><span class="dot google"></span> Google News</button>
        <button data-source="perplexity" class="chip"><span class="dot perplexity"></span> Perplexity</button>
      </div>
      <button id="themeToggle" class="icon-btn" aria-label="Toggle dark mode">☾</button>
    </div>
  </div>
</header>
<div class="subheader"><div class="subheader-inner">
  <div class="meta-left"><span id="generatedAt" class="meta-pill">Loading…</span><span id="statsPill" class="meta-pill muted"></span></div>
  <div class="meta-right"><span class="live-dot" style="width:8px;height:8px;background:#16a34a;border-radius:50%;display:inline-block;vertical-align:middle"></span> Live — edge cached · <span id="jalaliNow"></span></div>
</div></div>
  <nav class="category-bar" aria-label="Categories">
    <div class="category-bar-inner">
      <div class="category-bar-label">Browse:</div>
      <div id="categoryNav" class="cat-nav-horizontal" role="tablist"></div>
    </div>
  </nav>

  <main class="main-container">
    <!-- Hero -->
    <section id="hero" class="hero"></section>

    <!-- Feed -->
    <div id="feed"></div>

    <!-- Empty state -->
    <div id="emptyState" class="empty hidden">
      <div class="empty-icon">∅</div>
      <h3>No stories match</h3>
      <p>Try another category, source or search term.</p>
    </div>

    <!-- Info footer inside main (replaces old sidebar) -->
    <aside class="info-bar">
      <div class="info-bar-inner">
        <div>
          <div class="foot-title">How WirTech works</div>
          <p>WirTech merges <b>Google News</b> (RSS per topic) + <b>Perplexity Discover</b> (REST feed) into one feed. Full text & images are fetched from original publishers with fallback across sibling links — for <b>both sources you get the complete article text</b> in the reader.</p>
        </div>
        <a class="info-link" href="/api/news" target="_blank">API: /api/news →</a>
      </div>
    </aside>
  </main>
<div id="reader" class="reader" aria-hidden="true"><div class="reader-backdrop" data-close></div>
  <article class="reader-panel" role="dialog" aria-modal="true"><button class="reader-close" data-close>✕</button>
  <div class="reader-head"><div class="reader-badges"><span id="readerSource" class="badge"></span><span id="readerCategory" class="badge category"></span></div><h1 id="readerTitle"></h1><div id="readerMeta" class="reader-meta"></div></div>
  <figure id="readerFigure" class="reader-figure"></figure><div id="readerGallery" class="reader-gallery"></div><div id="readerContent" class="reader-content"></div><div id="readerLinks" class="reader-links"></div>
  </article>
</div>
<footer class="footer"><div class="footer-inner"><div class="footer-brand"><span class="logo-text"><b>Wir</b>Tech</span> — independent news curation.</div><div class="footer-links"><span id="footerStats"></span><a href="/api/news" target="_blank">API</a><a href="/health" target="_blank">Health</a></div></div></footer>
<script>window.__WIRTECH_DATA__=${embedded};</script>
<script>
/* WirTech Worker inline JS — same UX as docs/assets/js/app.js */
const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
const state={data:window.__WIRTECH_DATA__, items:[], filtered:[], activeCategory:"All", activeSource:"all", search:""};
(function initTheme(){const saved=localStorage.getItem("wirtech-theme");const prefers=matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.setAttribute("data-theme", saved||(prefers?"dark":"light"));$("#themeToggle").addEventListener("click",()=>{const cur=document.documentElement.getAttribute("data-theme");const nxt=cur==="dark"?"light":"dark";document.documentElement.setAttribute("data-theme",nxt);localStorage.setItem("wirtech-theme",nxt);});})();
function jalaliNowText(){try{const now=new Date();const fmt=new Intl.DateTimeFormat("en-GB-u-ca-persian",{day:"2-digit",month:"2-digit",year:"numeric",timeZone:"Asia/Tehran"});const p=fmt.formatToParts(now);const y=p.find(x=>x.type==="year")?.value,m=p.find(x=>x.type==="month")?.value,d=p.find(x=>x.type==="day")?.value;const t=new Intl.DateTimeFormat("en-GB",{hour:"2-digit",minute:"2-digit",timeZone:"Asia/Tehran",hour12:false}).format(now);return \`\${y}/\${m}/\${d} — \${t} Tehran\`}catch{return ""}}
function bucketFor(iso){const ms=Date.now()-new Date(iso).getTime(),h=ms/3600000;if(h<1)return "Last hour";if(h<24)return "Today";if(h<48)return "Yesterday";return "Earlier"}const BUCKET_ORDER=["Last hour","Today","Yesterday","Earlier"];
function sourceBadge(s){return s==="google_news"?'<span class="badge google">● Google News</span>':s==="perplexity"?'<span class="badge perplexity">◆ Perplexity</span>':'<span class="badge">'+s+'</span>'}
function esc(s){return (s||"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;")}
function cardHTML(it){const img=it.images&&it.images[0];const imgHTML=img?'<img loading="lazy" src="'+esc(img)+'" alt="" onerror="this.style.display=\\'none\\'"/>':'<div class="img-fallback">WirTech</div>';const linksCount=it.links?it.links.length:0;const pub=it.links?.[0]?.publisher||it.source;const excerpt=it.content?it.content.slice(0,220).replace(/\n/g,' ').trim()+(it.content.length>220?'…':''):'';const excerptHTML=excerpt?'<div class="card-excerpt"><div class="card-excerpt-label">Full text preview — click Reader for complete</div>'+esc(excerpt)+'</div>':'';return '<article class="card" data-id="'+esc(it.id)+'"><div class="card-media"><div class="card-badges">'+sourceBadge(it.source)+' <span class="badge category">'+esc(it.category)+'</span></div>'+imgHTML+'</div><div class="card-body"><h3 class="card-title">'+esc(it.title)+'</h3><p class="card-caption">'+esc(it.caption||"")+'</p>'+excerptHTML+'<div class="card-meta"><div>🕒 '+esc(it.published_gregorian||"")+' · <span dir="rtl">'+esc(it.published_jalali||"")+'</span></div><div class="card-links">'+esc(pub)+' · '+linksCount+' source'+(linksCount!==1?'s':'')+'</div><div class="card-actions"><button class="btn-small primary" data-read>📖 Full report</button><a class="btn-small" href="'+esc(it.primary_link)+'" target="_blank" rel="noopener" style="text-align:center;text-decoration:none">Open original ↗</a></div></div></div></article>'}
function renderCategories(){const nav=$("#categoryNav"),counts={};for(const it of state.items){counts[it.category]=(counts[it.category]||0)+1;for(const ex of (it._also_in||[])) counts[ex]=(counts[ex]||0)+1}const allCount=state.items.length,cats=["All",...state.data.categories];nav.innerHTML=cats.map(cat=>{const c=cat==="All"?allCount:(counts[cat]||0);const active=state.activeCategory===cat?" active":"";const aria=state.activeCategory===cat?' aria-selected="true"':'';return '<button class="cat-btn'+active+'" data-cat="'+esc(cat)+'" role="tab"'+aria+'><span>'+esc(cat)+'</span><span class="count">'+c+'</span></button>'}).join("");nav.querySelectorAll(".cat-btn").forEach(btn=> btn.addEventListener("click",()=>{state.activeCategory=btn.dataset.cat;render();btn.scrollIntoView({behavior:"smooth",inline:"center",block:"nearest"});}));}
function applyFilters(){let out=state.items;if(state.activeCategory!=="All") out=out.filter(it=> it.category===state.activeCategory || (it._also_in||[]).includes(state.activeCategory));if(state.activeSource!=="all") out=out.filter(it=> it.source===state.activeSource);if(state.search){const q=state.search.toLowerCase();out=out.filter(it=> it.title.toLowerCase().includes(q)||(it.caption||"").toLowerCase().includes(q)||(it.category||"").toLowerCase().includes(q)||(it.links||[]).some(l=>(l.publisher||"").toLowerCase().includes(q)));}state.filtered=out}
function renderHero(){const hero=$("#hero"),top=state.filtered[0];if(!top){hero.style.display="none";return}hero.style.display="grid";const img=top.images&&top.images[0]?'<img loading="eager" src="'+esc(top.images[0])+'" alt="">':'<div class="img-fallback">WirTech</div>';hero.innerHTML='<div class="hero-media"><span class="hero-badge">★ Featured</span>'+img+'</div><div class="hero-body"><div class="hero-kicker">'+sourceBadge(top.source)+' <span class="badge category">'+esc(top.category)+'</span></div><h2 class="hero-title">'+esc(top.title)+'</h2><p class="hero-caption">'+esc(top.caption||"")+'</p><div class="hero-meta"><span>'+esc(top.published_gregorian||"")+'</span><span dir="rtl">'+esc(top.published_jalali||"")+'</span><span>· '+esc(top.links?.[0]?.publisher||"")+'</span></div><button class="hero-cta" data-id="'+esc(top.id)+'">Read story →</button></div>';hero.querySelector(".hero-cta").addEventListener("click",()=> openReader(top.id));}
function renderFeed(){const feed=$("#feed"),empty=$("#emptyState");if(state.filtered.length===0){feed.innerHTML="";empty.classList.remove("hidden");$("#hero").style.display="none";return}empty.classList.add("hidden");let html="";if(state.activeCategory==="All"){const byCat={};for(const it of state.filtered){const c=it.category;(byCat[c]||(byCat[c]=[])).push(it)}const order=state.data.categories,catsOrdered=Object.keys(byCat).sort((a,b)=> order.indexOf(a)-order.indexOf(b));for(const cat of catsOrdered){const items=byCat[cat];const byBucket={};for(const it of items){const b=bucketFor(it.published_at_iso);(byBucket[b]||(byBucket[b]=[])).push(it)}html+='<section class="section"><div class="section-head"><h2 class="section-title">'+esc(cat)+'</h2><span class="section-count">'+items.length+' stories</span></div>';for(const bucket of BUCKET_ORDER){const arr=byBucket[bucket];if(!arr)continue;html+='<div class="bucket"><h3 class="bucket-title">'+bucket+' — '+arr.length+'</h3><div class="grid">'+arr.map(cardHTML).join("")+'</div></div>'}html+='</section>'}feed.innerHTML=html;}else{const byBucket={};for(const it of state.filtered){const b=bucketFor(it.published_at_iso);(byBucket[b]||(byBucket[b]=[])).push(it)}let h='<section class="section"><div class="section-head"><h2 class="section-title">'+esc(state.activeCategory)+'</h2><span class="section-count">'+state.filtered.length+' stories</span></div>';for(const bucket of BUCKET_ORDER){const arr=byBucket[bucket];if(!arr)continue;h+='<div class="bucket"><h3 class="bucket-title">'+bucket+'</h3><div class="grid">'+arr.map(cardHTML).join("")+'</div></div>'}h+='</section>';feed.innerHTML=h}feed.querySelectorAll(".card").forEach(card=>{const id=card.dataset.id;card.addEventListener("click",e=>{ if(e.target.closest("a"))return;openReader(id)});const btn=card.querySelector("[data-read]");if(btn) btn.addEventListener("click",e=>{e.stopPropagation();openReader(id)})});}
function render(){applyFilters();renderCategories();renderHero();renderFeed()}
function openReader(id){const it=state.items.find(x=>x.id===id)||state.filtered.find(x=>x.id===id);if(!it)return;$("#readerSource").innerHTML=it.source==="google_news"?"● Google News — Full report":it.source==="perplexity"?"◆ Perplexity — Full report":esc(it.source);$("#readerSource").className="badge "+(it.source==="google_news"?"google":it.source==="perplexity"?"perplexity":"");$("#readerCategory").textContent=it.category;$("#readerTitle").textContent=it.title;$("#readerMeta").innerHTML='<span>'+esc(it.published_gregorian||"")+'</span> <span dir="rtl">'+esc(it.published_jalali||"")+'</span> <span>· '+(it._word_count||"")+' words</span> '+(it.content_from?'· full text via <a href="'+esc(it.content_from)+'" target="_blank" rel="noopener">original publisher</a>':"");const fig=$("#readerFigure");if(it.images&&it.images[0]){fig.innerHTML='<img src="'+esc(it.images[0])+'" alt=""><figcaption>'+esc(it.title)+' — '+esc(it.links?.[0]?.publisher||"")+'</figcaption>';fig.style.display="block"}else fig.style.display="none";const gal=$("#readerGallery");if(it.images&&it.images.length>1){gal.innerHTML=it.images.slice(1).map(u=>'<img loading="lazy" src="'+esc(u)+'" alt="">').join("");gal.style.display="flex"}else gal.style.display="none";const fullText=it.content||it.caption||"No full text available. Open original sources below.";$("#readerContent").innerHTML='<div class="reader-content-full-label"><span></span> Full report — complete article text</div>'+esc(fullText).replaceAll("\n","<br>");const links=$("#readerLinks");links.innerHTML='<h3>Sources & attribution — '+(it.links?.length||0)+' link'+((it.links?.length||0)!==1?'s':'')+'</h3>'+(it.links||[]).map(l=>'<a class="source-link" href="'+esc(l.url)+'" target="_blank" rel="noopener"><span><b>'+esc(l.publisher||new URL(l.url).hostname)+'</b><br><small>'+esc(l.url.slice(0,80))+'</small></span><span>'+(l.has_full_text?'<span class="has-text">Full text</span>':'')+' ↗</span></a>').join("")+'<p style="font-size:12px;color:var(--muted);margin:8px 0 0">WirTech shows source attribution + link to the original for every story.</p>';$("#reader").classList.add("open");$("#reader").setAttribute("aria-hidden","false");document.body.style.overflow="hidden";history.pushState({reader:id},"")}
function closeReader(){$("#reader").classList.remove("open");$("#reader").setAttribute("aria-hidden","true");document.body.style.overflow=""}
$$("[data-close]").forEach(el=> el.addEventListener("click", closeReader));document.addEventListener("keydown",e=>{if(e.key==="Escape") closeReader()});window.addEventListener("popstate",closeReader);
$$(".chip").forEach(chip=> chip.addEventListener("click",()=>{ $$(".chip").forEach(c=>c.classList.remove("active"));chip.classList.add("active");state.activeSource=chip.dataset.source;render()}));
const input=$("#searchInput");let t;input.addEventListener("input",()=>{clearTimeout(t);t=setTimeout(()=>{state.search=input.value.trim();render()},220)});document.addEventListener("keydown",e=>{ if(e.key==="/"&&document.activeElement!==input){e.preventDefault();input.focus()}});
if(state.data.meta){const m=state.data.meta,total=m.stats?.total||state.items.length,demo=m.is_demo?' <span style="background:#f59e0b;color:white;padding:2px 6px;border-radius:6px;font-size:10px">DEMO</span>':"";$("#generatedAt").innerHTML='Updated: '+esc(m.generated_at_gregorian||m.generated_at)+demo;$("#statsPill").textContent=total+' stories · '+(m.stats?.with_image||0)+' with images · '+(m.stats?.with_text||0)+' with full text';$("#footerStats").textContent=total+' stories · '+Object.entries(m.stats?.by_source||{}).map(([k,v])=> k+': '+v).join(" · ")}state.items=state.data.items||[];state.items.sort((a,b)=> new Date(b.published_at_iso)-new Date(a.published_at_iso));$("#jalaliNow").textContent=jalaliNowText();setInterval(()=> $("#jalaliNow").textContent=jalaliNowText(),60000);render();
</script>
</body>
</html>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch handler
// ─────────────────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx){
    const url=new URL(request.url);
    const path=url.pathname;

    // Health
    if(path==="/health"){
      const cached=await getCached(env);
      return new Response(JSON.stringify({ok:true, version:"1.0.0", brand:"WirTech", cachedAt: cached?.data?.meta?.generated_at||null, source: cached?.source||"none"}), {headers:{"content-type":"application/json","access-control-allow-origin":"*"}});
    }

    // API: /api/news (+ filters)
    if(path==="/api/news" || path==="/api/news.json"){
      let data=null;
      const cached=await getCached(env);
      if(cached?.data) data=cached.data;
      else {
        // cold start: build live (may be slow)
        try{
          data=await buildNews();
          ctx.waitUntil(putCache(data, env));
        }catch(e){
          return new Response(JSON.stringify({error:"build failed", detail: e.message}), {status:500, headers:{"content-type":"application/json"}});
        }
      }
      // Apply filters
      let items=data.items;
      const cat=url.searchParams.get("category");
      const src=url.searchParams.get("source");
      const q=url.searchParams.get("q");
      const limit=url.searchParams.get("limit");
      if(cat) items=items.filter(i=> i.category.toLowerCase()===cat.toLowerCase());
      if(src) items=items.filter(i=> i.source===src);
      if(q){ const qq=q.toLowerCase(); items=items.filter(i=> i.title.toLowerCase().includes(qq) || (i.caption||"").toLowerCase().includes(qq)); }
      if(limit){ const n=parseInt(limit,10); if(n>0 && n<200) items=items.slice(0,n); }
      const out={...data, items};
      // Stale-while-revalidate trigger in background if stale
      if(cached && cached.ageSec && cached.ageSec > CACHE_TTL_SEC){
        ctx.waitUntil(buildNews().then(d=> putCache(d, env)).catch(()=>{}));
        // add warning header
        return new Response(JSON.stringify(out), {headers:{"content-type":"application/json","access-control-allow-origin":"*","x-wirtech-stale":"1","cache-control":`public, max-age=30, stale-while-revalidate=${STALE_TTL_SEC}`}});
      }
      return new Response(JSON.stringify(out), {headers:{"content-type":"application/json","access-control-allow-origin":"*","cache-control":`public, max-age=${CACHE_TTL_SEC}, stale-while-revalidate=${STALE_TTL_SEC}`}});
    }

    // API docs: redirect /data/news.json like Pages
    if(path==="/data/news.json"){
      const cached=await getCached(env);
      if(cached?.data) return new Response(JSON.stringify(cached.data), {headers:{"content-type":"application/json","access-control-allow-origin":"*"}});
      return Response.redirect(new URL("/api/news", request.url).toString(), 302);
    }

    // Main page: /
    if(path==="/" || path==="/index.html"){
      let data=null;
      const cached=await getCached(env);
      if(cached?.data) data=cached.data;
      else {
        try{
          data=await buildNews();
          ctx.waitUntil(putCache(data, env));
        }catch(e){
          // fallback demo so page never errors
          data=finalize(demoItems().slice(0,20).sort((a,b)=> new Date(b.published_at_iso)-new Date(a.published_at_iso)), true, Date.now(), {google:0,pplx:0});
        }
      }
      // If stale, trigger background refresh
      if(cached && cached.ageSec && cached.ageSec > CACHE_TTL_SEC){
        ctx.waitUntil(buildNews().then(d=> putCache(d, env)).catch(()=>{}));
      }
      const html=htmlPage(data);
      const headers={"content-type":"text/html; charset=utf-8", "cache-control": `public, max-age=60, stale-while-revalidate=${STALE_TTL_SEC}`};
      if(cached?.source) headers["x-wirtech-cache"]=cached.source;
      return new Response(html, {headers});
    }

    // Static fallback: 404 with WirTech branding
    return new Response(`<!doctype html><html><head><title>WirTech — Not found</title><style>body{font-family:system-ui;padding:48px;text-align:center}</style></head><body><h1>WirTech</h1><p>Not found: ${url.pathname}</p><p><a href="/">Go home →</a></p></body></html>`, {status:404, headers:{"content-type":"text/html"}});
  },

  async scheduled(event, env, ctx){
    // Cron: refresh cache so eyeball requests are instant
    console.log("[scheduled] cron refresh triggered", event.cron);
    ctx.waitUntil((async ()=>{
      try{
        const data=await buildNews();
        await putCache(data, env);
        console.log("[scheduled] refreshed, items=", data.items.length, "is_demo=", data.meta.is_demo);
      }catch(e){ console.log("[scheduled] failed", e.message); }
    })());
  }
};
