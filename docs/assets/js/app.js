/* WirTech frontend — vanilla JS, no framework — fully responsive + full-text for both sources */
const DATA_URL = "./data/news.json";

const $ = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => [...r.querySelectorAll(s)];

const state = {
  data: null,
  items: [],
  filtered: [],
  activeCategory: "All",
  activeSource: "all",
  search: "",
};

/* Theme */
function initTheme(){
  const saved = localStorage.getItem("wirtech-theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = saved || (prefersDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", theme);
  $("#themeToggle").addEventListener("click", ()=>{
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("wirtech-theme", next);
  });
}

/* Jalali now */
function jalaliNowText(){
  try{
    const now = new Date();
    const fmt = new Intl.DateTimeFormat("en-GB-u-ca-persian", {day:"2-digit", month:"2-digit", year:"numeric", timeZone:"Asia/Tehran"});
    const parts = fmt.formatToParts(now);
    const y = parts.find(p=>p.type==="year")?.value;
    const m = parts.find(p=>p.type==="month")?.value;
    const d = parts.find(p=>p.type==="day")?.value;
    const t = new Intl.DateTimeFormat("en-GB", {hour:"2-digit", minute:"2-digit", timeZone:"Asia/Tehran", hour12:false}).format(now);
    return `${y}/${m}/${d} — ${t} Tehran`;
  }catch{ return ""; }
}

/* Time buckets */
function bucketFor(iso){
  const ms = Date.now() - new Date(iso).getTime();
  const h = ms / 3600000;
  if (h < 1) return "Last hour";
  if (h < 24) return "Today";
  if (h < 48) return "Yesterday";
  return "Earlier";
}
const BUCKET_ORDER = ["Last hour","Today","Yesterday","Earlier"];

function sourceBadge(source){
  if (source === "google_news") return `<span class="badge google">● Google News</span>`;
  if (source === "perplexity") return `<span class="badge perplexity">◆ Perplexity</span>`;
  return `<span class="badge">${source}</span>`;
}
function escapeHtml(s){
  return (s||"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
}

function cardHTML(item){
  const img = item.images && item.images[0];
  const imgHTML = img
    ? `<img loading="lazy" src="${escapeHtml(img)}" alt="" onerror="this.style.display='none'" />`
    : `<div class="img-fallback">WirTech</div>`;
  const linksCount = item.links ? item.links.length : 0;
  const publisher = item.links?.[0]?.publisher || item.source;
  // Full-text preview — show first 180 chars of content for BOTH sources in card
  const excerpt = item.content ? item.content.slice(0, 220).replace(/\n/g, " ").trim() + (item.content.length>220 ? "…" : "") : "";
  const excerptHTML = excerpt
    ? `<div class="card-excerpt"><div class="card-excerpt-label">Full text preview — click Reader for complete</div>${escapeHtml(excerpt)}</div>`
    : "";
  return `
    <article class="card" data-id="${escapeHtml(item.id)}">
      <div class="card-media">
        <div class="card-badges">
          ${sourceBadge(item.source)}
          <span class="badge category">${escapeHtml(item.category)}</span>
        </div>
        ${imgHTML}
      </div>
      <div class="card-body">
        <h3 class="card-title">${escapeHtml(item.title)}</h3>
        <p class="card-caption">${escapeHtml(item.caption || "")}</p>
        ${excerptHTML}
        <div class="card-meta">
          <div>🕒 ${escapeHtml(item.published_gregorian || "")} · <span dir="rtl" lang="fa">${escapeHtml(item.published_jalali || "")}</span></div>
          <div class="card-links">${escapeHtml(publisher)} · ${linksCount} source${linksCount!==1?"s":""} · ${item._word_count||""} words</div>
          <div class="card-actions">
            <button class="btn-small primary" data-read>📖 Full report</button>
            <a class="btn-small" href="${escapeHtml(item.primary_link)}" target="_blank" rel="noopener">Open original ↗</a>
          </div>
        </div>
      </div>
    </article>
  `;
}

function renderCategories(){
  const nav = $("#categoryNav");
  const counts = {};
  for (const it of state.items){
    counts[it.category] = (counts[it.category]||0)+1;
    for (const extra of (it._also_in||[])){
      counts[extra] = (counts[extra]||0)+1;
    }
  }
  const allCount = state.items.length;
  const cats = ["All", ...state.data.categories];
  nav.innerHTML = cats.map(cat=>{
    const c = cat==="All" ? allCount : (counts[cat]||0);
    const active = state.activeCategory===cat ? " active" : "";
    const aria = state.activeCategory===cat ? ` aria-selected="true"` : "";
    return `<button class="cat-btn${active}" data-cat="${escapeHtml(cat)}" role="tab"${aria}><span>${escapeHtml(cat)}</span><span class="count">${c}</span></button>`;
  }).join("");

  nav.querySelectorAll(".cat-btn").forEach(btn=>{
    btn.addEventListener("click", ()=>{
      state.activeCategory = btn.dataset.cat;
      render();
      // scroll into view on mobile
      btn.scrollIntoView({behavior:"smooth", inline:"center", block:"nearest"});
    });
  });
}

function applyFilters(){
  let out = state.items;
  if (state.activeCategory !== "All"){
    out = out.filter(it => it.category === state.activeCategory || (it._also_in||[]).includes(state.activeCategory));
  }
  if (state.activeSource !== "all"){
    out = out.filter(it => it.source === state.activeSource);
  }
  if (state.search){
    const q = state.search.toLowerCase();
    out = out.filter(it =>
      it.title.toLowerCase().includes(q) ||
      (it.caption||"").toLowerCase().includes(q) ||
      (it.content||"").toLowerCase().includes(q) ||
      (it.category||"").toLowerCase().includes(q) ||
      (it.links||[]).some(l => (l.publisher||"").toLowerCase().includes(q))
    );
  }
  state.filtered = out;
}

function renderHero(){
  const hero = $("#hero");
  const top = state.filtered[0];
  if (!top){
    hero.style.display="none"; return;
  }
  hero.style.display="grid";
  const img = top.images && top.images[0] ? `<img loading="eager" src="${escapeHtml(top.images[0])}" alt="">` : `<div class="img-fallback">WirTech</div>`;
  hero.innerHTML = `
    <div class="hero-media">
      <span class="hero-badge">★ Featured</span>
      ${img}
    </div>
    <div class="hero-body">
      <div class="hero-kicker">
        ${sourceBadge(top.source)}
        <span class="badge category">${escapeHtml(top.category)}</span>
      </div>
      <h2 class="hero-title">${escapeHtml(top.title)}</h2>
      <p class="hero-caption">${escapeHtml(top.caption || "")}</p>
      <div class="hero-meta">
        <span>${escapeHtml(top.published_gregorian||"")}</span>
        <span dir="rtl">${escapeHtml(top.published_jalali||"")}</span>
        <span>· ${escapeHtml(top.links?.[0]?.publisher||"")}</span>
      </div>
      <button class="hero-cta" data-id="${escapeHtml(top.id)}">📖 Read full report →</button>
    </div>
  `;
  hero.querySelector(".hero-cta").addEventListener("click", ()=> openReader(top.id));
  hero.querySelector(".hero-media").addEventListener("click", ()=> openReader(top.id));
}

function renderFeed(){
  const feed = $("#feed");
  const empty = $("#emptyState");
  if (state.filtered.length===0){
    feed.innerHTML="";
    empty.classList.remove("hidden");
    $("#hero").style.display="none";
    return;
  }
  empty.classList.add("hidden");

  if (state.activeCategory === "All"){
    const byCat = {};
    for (const it of state.filtered){
      const c = it.category;
      if (!byCat[c]) byCat[c]=[];
      byCat[c].push(it);
    }
    const order = state.data.categories;
    const catsOrdered = Object.keys(byCat).sort((a,b)=> order.indexOf(a)-order.indexOf(b));

    let html="";
    for (const cat of catsOrdered){
      const items = byCat[cat];
      const byBucket = {};
      for (const it of items){
        const b = bucketFor(it.published_at_iso);
        if (!byBucket[b]) byBucket[b]=[];
        byBucket[b].push(it);
      }
      html += `<section class="section"><div class="section-head"><h2 class="section-title">${escapeHtml(cat)}</h2><span class="section-count">${items.length} stories</span></div>`;
      for (const bucket of BUCKET_ORDER){
        const arr = byBucket[bucket];
        if (!arr || arr.length===0) continue;
        html += `<div class="bucket"><h3 class="bucket-title">${bucket} — ${arr.length}</h3><div class="grid">${arr.map(cardHTML).join("")}</div></div>`;
      }
      html += `</section>`;
    }
    feed.innerHTML = html;
  } else {
    const byBucket={};
    for (const it of state.filtered){
      const b=bucketFor(it.published_at_iso);
      if(!byBucket[b]) byBucket[b]=[];
      byBucket[b].push(it);
    }
    let html=`<section class="section"><div class="section-head"><h2 class="section-title">${escapeHtml(state.activeCategory)}</h2><span class="section-count">${state.filtered.length} stories</span></div>`;
    for (const bucket of BUCKET_ORDER){
      const arr=byBucket[bucket];
      if(!arr) continue;
      html += `<div class="bucket"><h3 class="bucket-title">${bucket}</h3><div class="grid">${arr.map(cardHTML).join("")}</div></div>`;
    }
    html += `</section>`;
    feed.innerHTML = html;
  }

  feed.querySelectorAll(".card").forEach(card=>{
    const id=card.dataset.id;
    card.addEventListener("click", (e)=>{
      if (e.target.closest("a")) return;
      openReader(id);
    });
    const btn=card.querySelector("[data-read]");
    if(btn) btn.addEventListener("click", (e)=>{ e.stopPropagation(); openReader(id); });
  });
}

function render(){
  applyFilters();
  renderCategories();
  renderHero();
  renderFeed();
}

/* Reader — full report for BOTH sources */
function openReader(id){
  const item = state.items.find(x=>x.id===id) || state.filtered.find(x=>x.id===id);
  if(!item) return;
  $("#readerSource").innerHTML = item.source==="google_news" ? "● Google News — Full report" : item.source==="perplexity" ? "◆ Perplexity — Full report" : escapeHtml(item.source);
  $("#readerSource").className = "badge " + (item.source==="google_news" ? "google" : item.source==="perplexity" ? "perplexity" : "");
  $("#readerCategory").textContent = item.category;
  $("#readerTitle").textContent = item.title;
  $("#readerMeta").innerHTML = `
    <span>${escapeHtml(item.published_gregorian||"")}</span>
    <span dir="rtl">${escapeHtml(item.published_jalali||"")}</span>
    <span>· ${item._word_count||""} words</span>
    ${item.content_from ? `<span>· full text via <a href="${escapeHtml(item.content_from)}" target="_blank" rel="noopener">original publisher</a></span>` : ""}
    ${item._also_in ? `<span>· also in ${(item._also_in||[]).join(", ")}</span>` : ""}
  `;
  const fig = $("#readerFigure");
  if (item.images && item.images[0]){
    fig.innerHTML = `<img src="${escapeHtml(item.images[0])}" alt=""><figcaption>${escapeHtml(item.title)} — ${escapeHtml(item.links?.[0]?.publisher||"")}</figcaption>`;
    fig.style.display="block";
  } else {
    fig.style.display="none";
  }
  const gal = $("#readerGallery");
  if (item.images && item.images.length>1){
    gal.innerHTML = item.images.slice(1).map(u=>`<img loading="lazy" src="${escapeHtml(u)}" alt="">`).join("");
    gal.style.display="flex";
  } else {
    gal.style.display="none";
  }
  // Full report content — for BOTH google_news & perplexity we have complete text
  const fullText = item.content || item.caption || "No full text available. Open original sources below.";
  $("#readerContent").innerHTML = `
    <div class="reader-content-full-label"><span></span> Full report — complete article text</div>
    ${escapeHtml(fullText).replaceAll("\n", "<br>")}
  `;
  const links = $("#readerLinks");
  const linksHTML = (item.links||[]).map(l=>`
    <a class="source-link" href="${escapeHtml(l.url)}" target="_blank" rel="noopener">
      <span><b>${escapeHtml(l.publisher|| new URL(l.url).hostname)}</b><br><small>${escapeHtml(l.url.slice(0,90))}</small></span>
      <span style="display:flex; gap:6px; align-items:center">
        ${l.has_full_text ? `<span class="has-text">Full text</span>` : ""}
        <span>↗</span>
      </span>
    </a>
  `).join("");
  links.innerHTML = `<h3>Sources & attribution — ${item.links?.length||0} link${(item.links?.length||0)!==1?"s":""}</h3>${linksHTML}<p style="font-size:12px; color:var(--muted); margin:8px 0 0">WirTech shows <b>full report text</b> for both Google News and Perplexity stories. If a publisher blocks extraction, we fall back to sibling links in the same cluster. All sources are attributed with direct links.</p>`;

  $("#reader").classList.add("open");
  $("#reader").setAttribute("aria-hidden","false");
  document.body.style.overflow="hidden";
  history.pushState({reader:id}, "");
}

function closeReader(){
  $("#reader").classList.remove("open");
  $("#reader").setAttribute("aria-hidden","true");
  document.body.style.overflow="";
}

function initReader(){
  $$("[data-close]").forEach(el=> el.addEventListener("click", closeReader));
  document.addEventListener("keydown", e=>{ if(e.key==="Escape") closeReader(); });
  window.addEventListener("popstate", closeReader);
  $("#reader").addEventListener("click", e=>{ if(e.target.id==="reader") closeReader(); });
}

function initFilters(){
  $$(".chip").forEach(chip=>{
    chip.addEventListener("click", ()=>{
      $$(".chip").forEach(c=>c.classList.remove("active"));
      chip.classList.add("active");
      state.activeSource = chip.dataset.source;
      render();
    });
  });
  const input=$("#searchInput");
  let t;
  input.addEventListener("input", ()=>{
    clearTimeout(t);
    t=setTimeout(()=>{ state.search=input.value.trim(); render(); }, 220);
  });
  document.addEventListener("keydown", e=>{
    if(e.key==="/" && document.activeElement!==input){
      e.preventDefault(); input.focus();
    }
  });
}

async function load(){
  try{
    const res = await fetch(DATA_URL, {cache:"no-store"});
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.data = data;
    state.items = data.items || [];
    state.items.sort((a,b)=> new Date(b.published_at_iso) - new Date(a.published_at_iso));
  }catch(e){
    console.error("Failed to load news.json", e);
    $("#feed").innerHTML = `<div class="empty"><h3>Could not load news data</h3><p>${escapeHtml(e.message)} — try refreshing or check <a href="./data/news.json">news.json</a></p></div>`;
    return;
  }
  if(state.data.meta){
    const m=state.data.meta;
    const total=m.stats?.total ?? state.items.length;
    const demoBadge = m.is_demo ? ` <span style="background:#f59e0b; color:white; padding:2px 6px; border-radius:6px; font-size:10px">DEMO</span>` : "";
    $("#generatedAt").innerHTML = `Updated: ${escapeHtml(m.generated_at_gregorian || m.generated_at)}${demoBadge}`;
    $("#statsPill").textContent = `${total} stories · ${m.stats?.with_image||0} with images · ${m.stats?.with_text||0} with full text`;
    $("#footerStats").textContent = `${total} stories · ${Object.entries(m.stats?.by_source||{}).map(([k,v])=>`${k}: ${v}`).join(" · ")}`;
  }
  $("#jalaliNow").textContent = jalaliNowText();
  setInterval(()=>{ $("#jalaliNow").textContent = jalaliNowText(); }, 60000);
  render();
}

initTheme();
initReader();
initFilters();
load();
