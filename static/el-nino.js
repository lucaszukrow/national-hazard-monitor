'use strict';
// The El Niño page: status text, strength chart, and the county history map.
const WINTERS = [['1982', '1982-83'], ['1997', '1997-98'], ['2015', '2015-16']];
const COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05'];       // this year first
// Dry (orange) to wet (blue), gray in the middle. Numbers are percent of normal.
const STEPS = [['Under 60%', '#e76624'], ['60 to 80%', '#b85a2a'], ['80 to 95%', '#7d4c33'], ['About normal', '#4a4f55'], ['105 to 120%', '#2f567f'], ['120 to 150%', '#2f74bd'], ['Over 150%', '#519ced']];
const CUTS = [60, 80, 95, 105, 120, 150];
const VIEWS = [['ravg', 'Average of all three'], ...WINTERS.map(([k, label]) => [`r${k}`, label]), ['outlook', 'NOAA\'s forecast for this season']];
let view = 'ravg', counties = null, map = null, picked = null, season = '';

const ordinal = (n) => n + (['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] || 'th');
const svg = (tag, attrs, text) => {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};

// ── Status and chart ──
async function drawStatus() {
  let feed;
  try { feed = await getFeed('enso'); } catch {
    $('#status').replaceChildren(el('p', {}, 'NOAA\'s El Niño data isn\'t loading right now. The county history below still works.'));
    $('#chart').replaceChildren(el('p', { class: 'quiet' }, 'The chart will be back when NOAA\'s data is.'));
    $('#chart-table').hidden = true;
    return;
  }
  const d = feed.data, t = d.discussion;
  $('#status').replaceChildren(
    t.status ? el('p', {}, el('strong', {}, `NOAA status: ${t.status}.`)) : '',
    t.synopsis ? el('p', {}, t.synopsis) : '',
    el('p', { class: 'quiet' }, `${t.issued ? `NOAA, ${t.issued}. ` : ''}`, el('a', { href: 'https://www.cpc.ncep.noaa.gov/products/analysis_monitoring/enso_advisory/ensodisc.shtml', target: '_blank', rel: 'noopener' }, 'Read the full discussion')));
  drawChart(d);
  let width = innerWidth;
  addEventListener('resize', () => { if (innerWidth !== width) { width = innerWidth; drawChart(d); } });
}

function drawChart(d) {
  // Drawn at the real width, so labels stay the same size on every screen.
  const W = Math.max(300, $('#chart').clientWidth), H = W < 600 ? 260 : 380, L = 34, R = 8, T = 16, B = 32;
  const years = [String(d.this_year), ...WINTERS.map(([k]) => k).filter((k) => k !== String(d.this_year))];
  const name = (y) => `${y}-${String(+y + 1).slice(2)}`;
  const values = years.flatMap((y) => d.events[y]).filter((v) => v != null);
  const lo = Math.min(-1, Math.floor(Math.min(...values) * 2) / 2), hi = Math.max(2.5, Math.ceil(Math.max(...values) * 2) / 2);
  const x = (i) => L + (i * (W - L - R)) / (d.seasons.length - 1), y = (v) => T + ((hi - v) * (H - T - B)) / (hi - lo);
  const FULL = { MJJ: 'May to Jul', JJA: 'Jun to Aug', JAS: 'Jul to Sep', ASO: 'Aug to Oct', SON: 'Sep to Nov', OND: 'Oct to Dec', NDJ: 'Nov to Jan', DJF: 'Dec to Feb', JFM: 'Jan to Mar', FMA: 'Feb to Apr', MAM: 'Mar to May', AMJ: 'Apr to Jun' };
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `El Niño strength by season for ${years.map(name).join(', ')}. The latest value is ${d.latest.value}. All numbers are in the table below.` });
  for (let v = Math.ceil(lo); v <= hi; v++) {
    s.append(svg('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: v === 0 ? '#52687b' : '#2c3b49' }), svg('text', { x: L - 10, y: y(v) + 4, 'text-anchor': 'end' }, v > 0 ? `+${v}` : v));
  }
  d.seasons.forEach((m, i) => { if (i % (W < 600 ? 6 : 3) === 0) s.append(svg('text', { x: x(i), y: H - 10, 'text-anchor': i === 0 ? 'start' : i === 12 ? 'end' : 'middle' }, FULL[m])); });
  const cross = svg('line', { y1: T, y2: H - B, stroke: '#a9b8c5', visibility: 'hidden' });
  s.append(cross);
  [...years].reverse().forEach((yr) => {
    const color = COLORS[years.indexOf(yr)], now = yr === String(d.this_year);
    const pts = d.events[yr].map((v, i) => (v == null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`)).filter(Boolean);
    s.append(svg('polyline', { points: pts.join(' '), fill: 'none', stroke: color, 'stroke-width': now ? 3.5 : 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    if (now && pts.length) {
      const [cx, cy] = pts[pts.length - 1].split(',');
      s.append(svg('circle', { cx, cy, r: 6, fill: color, stroke: '#0f161d', 'stroke-width': 2 }));
    }
  });
  const tip = el('div', { class: 'tip', hidden: true });
  const point = (e) => {
    const box = s.getBoundingClientRect();
    const i = Math.max(0, Math.min(12, Math.round((((e.clientX - box.left) / box.width) * W - L) / ((W - L - R) / 12))));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    tip.replaceChildren(el('strong', {}, FULL[d.seasons[i]]), ...years.map((yr, k) => el('div', {}, el('i', { style: `background:${COLORS[k]}` }), name(yr), el('b', {}, d.events[yr][i] == null ? 'not yet' : d.events[yr][i].toFixed(2)))));
    tip.hidden = false;
    const px = (x(i) / W) * box.width;
    tip.style.left = `${px > box.width / 2 ? px - tip.offsetWidth - 12 : px + 12}px`;
  };
  s.addEventListener('pointermove', point);
  s.addEventListener('pointerdown', point);
  s.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
  $('#chart').replaceChildren(el('div', { class: 'key' }, ...years.map((yr, k) => el('span', {}, el('i', { style: `background:${COLORS[k]}` }), k === 0 ? `${name(yr)} (now ${d.latest.value.toFixed(2)})` : name(yr)))), s, tip);
  $('#chart-table').replaceChildren(el('summary', {}, 'Show the numbers'), el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Season'), ...years.map((yr) => el('th', { scope: 'col' }, name(yr))))),
    el('tbody', {}, ...d.seasons.map((m, i) => el('tr', {}, el('th', { scope: 'row' }, FULL[m]), ...years.map((yr) => el('td', {}, d.events[yr][i] == null ? '–' : d.events[yr][i].toFixed(2)))))))));
}

// ── County map ──
function drawViews() {
  $('#views').replaceChildren(...VIEWS.map(([id, label]) => el('button', { type: 'button', 'aria-pressed': String(id === view), onclick: () => { view = id; drawViews(); paint(); } }, label)));
}

function paint() {
  const swatch = ([label, color]) => el('div', {}, el('span', { class: 'swatch', style: `background:${color}` }), label);
  const forecast = view === 'outlook';
  $('#legend').replaceChildren(...(forecast
    ? [el('strong', {}, season || 'Season ahead'), ...[['Wetter more likely', '#519ced'], ['Drier more likely', '#e76624'], ['Equal chances', '#4a4f55']].map(swatch)]
    : [el('strong', {}, 'Share of normal'), ...STEPS.map(swatch)]));
  if (!map?.getLayer('counties')) return;
  map.setLayoutProperty('outlook', 'visibility', forecast ? 'visible' : 'none');
  map.setPaintProperty('counties', 'fill-opacity', forecast ? 0 : 0.92);
  if (!forecast) map.setPaintProperty('counties', 'fill-color', ['case', ['has', view], ['step', ['get', view], STEPS[0][1], ...CUTS.flatMap((c, i) => [c, STEPS[i + 1][1]])], '#1f2c38']);
}

async function drawMap() {
  const shapes = getJSON(`/static/counties.geojson?v=${VERSION}`).then((r) => r.json()).then((d) => { counties = d; pickFromHash(); return d; });
  shapes.catch(() => $('#county').replaceChildren(el('p', {}, 'The county history couldn\'t load. Reload the page to try again.')));
  try {
    if (!TOKEN || !window.mapboxgl) throw new Error('no token or library');
    mapboxgl.accessToken = TOKEN;
    map = new mapboxgl.Map({ container: 'map', style: 'mapbox://styles/mapbox/dark-v11', projection: 'mercator', bounds: [[-125, 24], [-66, 50]], fitBoundsOptions: { padding: 12 }, cooperativeGestures: true, attributionControl: false });
  } catch (e) {
    console.error(e);
    $('#map').replaceChildren(el('p', { class: 'map-off' }, 'The map can\'t load in this browser. Search for your county above.'));
    return;
  }
  map.addControl(new mapboxgl.AttributionControl({ compact: true }));
  map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');
  map.on('load', async () => {
    const labels = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    let data;
    try { data = await shapes; } catch { return; }
    map.addSource('counties', { type: 'geojson', data });
    map.addSource('outlook', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'counties', type: 'fill', source: 'counties', paint: { 'fill-color': '#1f2c38' } }, labels);
    map.addLayer({ id: 'outlook', type: 'fill', source: 'outlook', layout: { visibility: 'none' }, paint: {
      'fill-color': ['match', ['get', 'cat'], 'Above', '#519ced', 'Below', '#e76624', '#4a4f55'],
      'fill-opacity': ['case', ['in', ['get', 'cat'], ['literal', ['Above', 'Below']]], ['interpolate', ['linear'], ['get', 'prob'], 33, 0.25, 70, 0.9], 0.5] } }, labels);
    map.addLayer({ id: 'edges', type: 'line', source: 'counties', paint: { 'line-color': '#0f161d', 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.2, 7, 1] } }, labels);
    map.addLayer({ id: 'picked', type: 'line', source: 'counties', filter: ['==', ['get', 'f'], picked || ''], paint: { 'line-color': '#eef3f7', 'line-width': 3 } });
    paint();
    if (picked) zoomTo(picked);
    map.on('click', 'counties', (e) => pick(e.features[0].properties.f));
    map.on('mouseenter', 'counties', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'counties', () => { map.getCanvas().style.cursor = ''; });
    getFeed('rain_outlook').then(({ data: o }) => { map.getSource('outlook').setData(o); season = seasonName(o.features[0]?.properties.season); if (season) VIEWS[VIEWS.length - 1][1] = `NOAA's forecast for ${season}`; drawViews(); paint(); })
      .catch(() => { VIEWS.pop(); if (view === 'outlook') view = 'ravg'; drawViews(); paint(); });
  });
}
function seasonName(code) {       // "JFM 2027" -> "Jan to Mar 2027"
  const order = 'JFMAMJJASONDJF', names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const [m, yr] = (code || '').split(' '), i = order.indexOf(m);
  return m && i >= 0 ? `${names[i]} to ${names[(i + 2) % 12]} ${yr}` : code || '';
}

function flat(geom) { return geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates; }
function inside([px, py], geom) {
  return flat(geom).some((poly) => poly.reduce((hit, r) => {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i][1] > py) !== (r[j][1] > py) && px < ((r[j][0] - r[i][0]) * (py - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) hit = !hit;
    return hit;
  }, false));
}
function zoomTo(fips) {
  const pts = flat(counties.features.find((f) => f.properties.f === fips).geometry).flatMap((p) => p[0]);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 90, maxZoom: 7, duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 900 });
}

function pick(fips, zoom) {
  const c = counties?.features.find((f) => f.properties.f === fips)?.properties;
  if (!c) return;
  picked = fips;
  history.replaceState(null, '', `#${fips}`);
  if (map?.getLayer('picked')) { map.setFilter('picked', ['==', ['get', 'f'], fips]); if (zoom) zoomTo(fips); }
  const title = `${c.n}${{ County: ' County', Parish: ' Parish', Borough: ' Borough' }[c.k] || ''}, ${c.s}`;
  if (!c.ravg) { $('#county').replaceChildren(el('h3', {}, title), el('p', {}, 'We don\'t have a NOAA winter record that matches this county.')); return; }
  const wet = WINTERS.filter(([k]) => c[`r${k}`] >= 105).length, dry = WINTERS.filter(([k]) => c[`r${k}`] <= 95).length;
  const verdict = wet === 3 ? 'All three were wetter than normal.' : dry === 3 ? 'All three were drier than normal.'
    : wet && dry ? 'They disagree, so history is a weak guide here.' : wet ? `${wet === 1 ? 'One was' : 'Two were'} wetter than normal; the rest were close to normal.` : dry ? `${dry === 1 ? 'One was' : 'Two were'} drier than normal; the rest were close to normal.` : 'All three were close to normal.';
  const max = Math.max(150, ...WINTERS.map(([k]) => c[`r${k}`]));
  const rank = (k) => {
    const r = c[`r${k}k`], n = c.rn, fromDry = n + 1 - r;
    return r === 1 ? `the wettest of ${n} winters` : fromDry === 1 ? `the driest of ${n} winters` : r <= n / 2 ? `${ordinal(r)} wettest of ${n}` : `${ordinal(fromDry)} driest of ${n}`;
  };
  $('#county').replaceChildren(el('h3', {}, title), el('p', {}, verdict),
    ...WINTERS.map(([k, label]) => el('div', { class: 'winter' }, el('div', {}, el('span', {}, label), el('strong', {}, `${c[`r${k}`]}% of normal`)),
      el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: `width:${(100 * c[`r${k}`]) / max}%` }), el('u', { style: `left:${10000 / max}%` })),
      el('span', { class: 'quiet' }, `${rank(k)}; ${Math.abs(c[`t${k}`]) < 0.5 ? 'normal temperature' : `${Math.abs(c[`t${k}`])}°F ${c[`t${k}`] > 0 ? 'warmer' : 'colder'}`}`))),
    el('p', { class: 'quiet' }, 'The white line marks a normal winter.'),
    el('a', { href: `/${slugify(title)}` }, 'See current alerts here'));
}
function pickFromHash() { const f = location.hash.slice(1); if (/^\d{5}$/.test(f)) pick(f, true); }

setupSearch((p) => {
  const hit = counties?.features.find((f) => (p.county ? slugify(`${f.properties.n} ${f.properties.k} ${f.properties.s}`) === p.slug : inside([p.lng, p.lat], f.geometry)))
    || counties?.features.find((f) => inside([p.lng, p.lat], f.geometry));
  if (!hit) { $('#county').replaceChildren(el('p', {}, 'We couldn\'t match that place to a county. Try tapping it on the map.')); return; }
  pick(hit.properties.f, true);
  $('#views').scrollIntoView({ block: 'start', behavior: 'smooth' });
});
addEventListener('hashchange', pickFromHash);
drawViews();
paint();
drawStatus();
drawMap();
