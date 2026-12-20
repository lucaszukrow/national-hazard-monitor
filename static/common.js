'use strict';
// Shared by every page: DOM helper, feed loading, dates, and the search box.
const TOKEN = document.body.dataset.token;
const VERSION = document.body.dataset.v;
const $ = (sel) => document.querySelector(sel);

// Builds elements with textContent only, so text from outside feeds can never become HTML.
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value == null) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...kids.flat().filter((k) => k != null && k !== false && k !== ''));
  return node;
}

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw Object.assign(new Error(`${url} answered ${r.status}`), { status: r.status });
  return r;
}

// A feed that hasn't loaded on the server yet answers 503; wait for it instead of showing "nothing".
async function getFeed(name, tries = 12) {
  for (let i = 0; ; i++) {
    try {
      const r = await getJSON(`/api/feed/${name}`);
      return { data: await r.json(), updated: r.headers.get('X-Data-Updated'), ok: r.headers.get('X-Data-Ok') === '1' };
    } catch (e) {
      if (e.status !== 503 || i >= tries) throw e;
      await new Promise((done) => setTimeout(done, 2500));
    }
  }
}

function ago(iso) {
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  if (min < 2) return 'just now';
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} hour${h === 1 ? '' : 's'} ago` : `${Math.round(h / 24)} days ago`;
}

function slugify(text) {
  return text.normalize('NFKD').replace(/[\u0300-\u036f'’.]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ── Place search (Mapbox geocoding) ──
async function geocode(query, opts = {}) {
  const params = new URLSearchParams({
    q: query, access_token: TOKEN, language: 'en', country: 'us,pr,vi,gu,as,mp', limit: '5',
    types: 'address,street,postcode,neighborhood,locality,place,district', ...opts,
  });
  const r = await getJSON(`https://api.mapbox.com/search/geocode/v6/forward?${params}`);
  return (await r.json()).features.map(toPlace);
}

function toPlace(feature) {
  const p = feature.properties;
  const ctx = p.context || {};
  const state = ctx.region?.region_code || ctx.country?.country_code || '';
  const isCounty = p.feature_type === 'district';
  const isTown = p.feature_type === 'place' || p.feature_type === 'locality';
  const town = isTown ? p.name : ctx.place?.name;
  const name = [p.name, isCounty || isTown ? null : town, state].filter((x, i, all) => x && all.indexOf(x) === i).join(', ');
  return {
    name, detail: (p.full_address || name).replace(/, United States$/, ''), state,
    lat: +p.coordinates.latitude.toFixed(4), lng: +p.coordinates.longitude.toFixed(4),
    // Only towns and counties get a link of their own; a street address never goes in the URL.
    slug: (isCounty || isTown) && state ? slugify(`${p.name} ${state}`) : null,
    shareSlug: town && state ? slugify(`${town} ${state}`) : null,
    county: isCounty,
  };
}

function setupSearch(onPick) {
  const form = $('#search'), input = $('#q'), list = $('#suggestions'), note = $('#search-note');
  let results = [], active = -1, timer, latest = 0;
  const say = (text) => { note.textContent = text || ''; note.hidden = !text; };
  const close = () => { list.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
  const pick = (place) => { close(); say(''); clearTimeout(timer); latest++; input.value = place.name; input.blur(); onPick(place); };
  const draw = () => {
    list.replaceChildren(...results.map((p, i) => el('li', {
      id: `sug-${i}`, role: 'option', 'aria-selected': String(i === active),
      onmousedown: (e) => { e.preventDefault(); pick(p); },
    }, p.detail)));
    list.hidden = !results.length;
    input.setAttribute('aria-expanded', String(!!results.length));
    if (active >= 0) input.setAttribute('aria-activedescendant', `sug-${active}`);
    else input.removeAttribute('aria-activedescendant');
  };
  input.addEventListener('input', () => {
    clearTimeout(timer); say('');
    const text = input.value.trim(), mine = ++latest;
    if (text.length < 3) { results = []; close(); return; }
    timer = setTimeout(async () => {
      try {
        const found = await geocode(text, { autocomplete: 'true' });
        if (mine === latest) { results = found; active = -1; draw(); }
      } catch { /* typing hints are optional; submitting reports the error */ }
    }, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !list.hidden) {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      draw();
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 100));
  input.addEventListener('focus', () => input.select());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    if (active >= 0) { pick(results[active]); return; }
    clearTimeout(timer);
    const mine = ++latest;
    say('Searching…');
    try {
      const found = await geocode(text);
      if (mine !== latest) return;
      if (found.length) pick(found[0]); else say(`No US place found for "${text}". Try a town and state, or a ZIP code.`);
    } catch { if (mine === latest) say('Search isn\'t responding. Check your connection and try again.'); }
  });
}
