'use strict';
// The map page. `place` is null for the national view, or the place being looked at.
const panel = $('#panel');
const US = [[-125, 24], [-66, 50]];
const LEVEL_COLORS = { warning: '#e5484d', watch: '#f0883e', advisory: '#d9c45a', statement: '#8ea3b5' };
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const feeds = {};            // name -> { data, updated, ok }
let map = null, mapReady = false;
let place = null, info = null, visit = 0;
let radius = 50;             // miles, for "Also nearby"
let eventFilter = null;      // national view: show one alert type on the map
let popup = null;
let pending = new Set();     // nearby feeds still on their way

// ─────────────────────────── Layers ───────────────────────────
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const num = (n) => Math.round(n).toLocaleString('en-US');
const sentence = (s) => cap(s.toLowerCase());
const circle = (color, size, extra = {}) => ({ type: 'circle', paint: {
  'circle-color': color, 'circle-radius': size, 'circle-opacity': 0.9, 'circle-stroke-width': 1.5, 'circle-stroke-color': '#0f161d', ...extra } });
const byLevel = ['match', ['get', 'level'], 'warning', LEVEL_COLORS.warning, 'watch', LEVEL_COLORS.watch, 'advisory', LEVEL_COLORS.advisory, LEVEL_COLORS.statement];
const GAUGE = { major: ['Major flooding', '#e5484d'], moderate: ['Moderate flooding', '#f0883e'], minor: ['Minor flooding', '#d9c45a'], action: ['Near flood level', '#6aabf1'] };
const AQI = [[300, 'Hazardous', '#a0526d'], [200, 'Very unhealthy', '#a06cd5'], [150, 'Unhealthy', '#e5484d'], [100, 'Unhealthy for sensitive groups', '#f0883e'], [50, 'Moderate', '#d9c45a'], [-1, 'Good', '#4fae74']];
const aqi = (v) => AQI.find(([min]) => v > min);
const OUTLOOK = { TSTM: ['General thunderstorms', '#7fb98a'], MRGL: ['Marginal risk', '#3f8f55'], SLGT: ['Slight risk', '#d9c45a'], ENH: ['Enhanced risk', '#f0883e'], MDT: ['Moderate risk', '#e5484d'], HIGH: ['High risk', '#d94fc0'] };
const DROUGHT = [['Abnormally dry', '#e8d9a8'], ['Moderate drought', '#d9b36c'], ['Severe drought', '#c08840'], ['Extreme drought', '#96602a'], ['Exceptional drought', '#6b3e1a']];
const day = (t) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(new Date(t).getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) }).format(new Date(t));
const fireSize = (p) => [`${num(p.acres)} acres, ${p.contained == null ? 'containment not reported' : `${p.contained}% contained`}${p.reported ? `, as of ${day(p.reported)}` : ''}.`,
  p.found && `Found ${day(p.found)}.`].filter(Boolean).join(' ');
const matchMap = (key, obj, pick, other) => ['match', ['get', key], ...Object.entries(obj).flatMap(([k, v]) => [k, pick(v)]), other];

// id: { name, feed(s), layers, legend, tell(props) -> [title, detail, url] }. `near` layers join the place view.
const GROUPS = {
  alerts: { name: 'Alerts', chip: true, feeds: ['alerts'], legend: [['Warning', LEVEL_COLORS.warning], ['Watch', LEVEL_COLORS.watch], ['Advisory', LEVEL_COLORS.advisory], ['Other notice', LEVEL_COLORS.statement]],
    layers: {
      'alerts-fill': { feed: 'alerts', type: 'fill', paint: { 'fill-color': byLevel, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 5, ['match', ['get', 'level'], 'warning', 0.42, 'watch', 0.32, 'advisory', 0.2, 0.1], 8, ['match', ['get', 'level'], 'warning', 0.2, 'watch', 0.17, 'advisory', 0.12, 0.08]] } },
      'alerts-line': { feed: 'alerts', type: 'line', paint: { 'line-color': byLevel, 'line-width': ['match', ['get', 'level'], 'warning', 1.4, 0.7], 'line-opacity': 0.8 } } } },
  radar: { name: 'Radar', chip: true, feeds: [], legend: [['Light rain or snow', '#3fae4f'], ['Moderate', '#e8d44d'], ['Heavy', '#d8392f']], layers: { radar: { raster: 'radar' } } },
  fire: { name: 'Fire and smoke', chip: true, near: true, feeds: ['wildfires', 'heat', 'smoke'],
    legend: [['Wildfire, 10+ acres, found or reported on in the last 2 weeks', '#e5484d', 1], ['Satellite heat spot (may not be a fire)', '#d9a066', 1], ['Smoke', '#8b8f94']],
    layers: {
      'smoke-fill': { feed: 'smoke', type: 'fill', paint: { 'fill-color': '#a9adb2', 'fill-opacity': ['match', ['get', 'density'], 'Heavy', 0.45, 'Medium', 0.3, 0.16] } },
      'fire-area': { feed: 'wildfires', type: 'fill', filter: ['==', ['get', 'kind'], 'outline'], paint: { 'fill-color': '#e5484d', 'fill-opacity': 0.4, 'fill-outline-color': '#ff8a8d' } },
      'heat-dots': { feed: 'heat', point: true, ...circle('#d9a066', ['interpolate', ['linear'], ['zoom'], 3, 2, 9, 5], { 'circle-stroke-width': 0.5 }),
        tell: (p) => ['Satellite heat spot', `Seen ${clock(p.time)}. May be a fire, a controlled burn or a factory.`] },
      'fire-dots': { feed: 'wildfires', point: true, filter: ['==', ['get', 'kind'], 'fire'], ...circle('#e5484d', ['interpolate', ['linear'], ['get', 'acres'], 0, 4, 1000, 6, 50000, 11]),
        tell: (p) => [`${p.name} fire`, fireSize(p)] } } },
  hurricanes: { name: 'Hurricanes', feeds: ['hurricanes'], legend: [['Forecast cone', '#b9c6d3'], ['Forecast position', '#eef3f7', 1]],
    layers: {
      cone: { feed: 'hurricanes', type: 'fill', filter: ['==', ['get', 'part'], 'cone'], paint: { 'fill-color': '#eef3f7', 'fill-opacity': 0.22 } },
      track: { feed: 'hurricanes', type: 'line', filter: ['==', ['get', 'part'], 'track'], paint: { 'line-color': '#eef3f7', 'line-width': 2 } },
      'storm-points': { feed: 'hurricanes', filter: ['==', ['get', 'part'], 'point'], ...circle('#eef3f7', 6), tell: (p) => [p.storm, [p.when, p.wind && `winds ${Math.round(p.wind * 1.151)} mph`].filter(Boolean).join(', ')] } } },
  gauges: { name: 'River flooding', near: true, feeds: ['gauges'], legend: Object.values(GAUGE).map((g) => [...g, 1]),
    layers: { 'gauge-dots': { feed: 'gauges', point: true, ...circle(matchMap('status', GAUGE, (g) => g[1], '#6aabf1'), 5),
      tell: (p) => [`${p.waterbody || 'River'}: ${GAUGE[p.status]?.[0].toLowerCase() || p.status}`, `${p.location ? `${p.location}. ` : ''}${p.observed} ${p.units}${p.flood ? `; floods at ${p.flood} ${p.units}` : ''}. Read ${clock(p.time)}.`, p.url] } } },
  quakes: { name: 'Earthquakes, last 24 hours', near: true, feeds: ['quakes'], legend: [['Earthquake, sized by strength', '#b79cf0', 1]],
    layers: { 'quake-dots': { feed: 'quakes', point: true, ...circle('#b79cf0', ['interpolate', ['linear'], ['get', 'mag'], 2.5, 4, 5, 10, 7, 20], { 'circle-opacity': 0.7 }),
      tell: (p) => [`Magnitude ${p.mag.toFixed(1)} earthquake`, `${p.place}, ${clock(p.time)}`, p.url] } } },
  reports: { name: 'Storm reports, last 24 hours', near: true, feeds: ['reports'], legend: [['Storm report', '#5fc9b8', 1]],
    layers: { 'report-dots': { feed: 'reports', point: true, ...circle('#5fc9b8', 4.5),
      tell: (p) => [reportName(p), [p.city && `${p.city}, ${p.state}`, clock(p.time)].filter(Boolean).join(', ') + (p.remark ? `. ${p.remark}` : '')] } } },
  outlook: { name: 'Thunderstorm outlook, today', feeds: ['outlook'], legend: Object.values(OUTLOOK),
    layers: { 'outlook-fill': { feed: 'outlook', type: 'fill', paint: { 'fill-color': matchMap('label', OUTLOOK, (o) => o[1], '#7fb98a'), 'fill-opacity': 0.35 } } } },
  air: { name: 'Air quality', feeds: ['air'], legend: [...AQI].reverse().map(([, n, c]) => [n, c, 1]),
    layers: { 'air-dots': { feed: 'air', ...circle(['step', ['get', 'aqi'], ...[...AQI].reverse().flatMap(([min, , c], i) => i ? [min + 1, c] : [c])], 5),
      tell: (p) => [`Air quality ${p.aqi}: ${aqi(p.aqi)[1].toLowerCase()}`, p.what] } } },
  drought: { name: 'Drought', feeds: ['drought'], legend: DROUGHT,
    layers: { 'drought-fill': { feed: 'drought', type: 'fill', paint: { 'fill-color': ['match', ['get', 'dm'], ...DROUGHT.flatMap((d, i) => [i, d[1]]), '#e8d9a8'], 'fill-opacity': 0.5 } } } },
  volcanoes: { name: 'Volcanoes on alert', near: true, feeds: ['volcanoes'], legend: [['Volcano on alert (zoom out for Alaska and Hawaii)', '#f0883e', 1]],
    layers: { 'volcano-dots': { feed: 'volcanoes', point: true, ...circle('#f0883e', 8), tell: (p) => [`${p.name} volcano: ${p.alert}`, p.note, p.url] } } },
  shelters: { name: 'Open shelters', near: true, feeds: ['shelters'], legend: [['Open shelter', '#4fae74', 1]],
    layers: { 'shelter-dots': { feed: 'shelters', point: true, ...circle('#4fae74', 7), tell: (p) => [p.name, p.address] } } },
  marine: { name: 'Alerts at sea', feeds: ['alerts'], legend: [], layers: {} },
  satellite: { name: 'Satellite photo', feeds: [], legend: [], layers: { satellite: { raster: 'satellite' } } },
};
let on = new Set(['alerts']);
let onBeforePlace = null;
let nearbyGroups = new Set();       // layer groups with something inside the place's circle

function reportName(p) {
  const names = { 'TSTM WND GST': 'Thunderstorm wind gust', 'TSTM WND DMG': 'Thunderstorm wind damage', 'NON-TSTM WND GST': 'Wind gust', 'NON-TSTM WND DMG': 'Wind damage' };
  const size = p.size ? `, ${p.size} ${p.unit.toLowerCase().replace(/^inch(es)?$/, p.size === 1 ? 'inch' : 'inches')}` : '';
  return (names[p.kind] || sentence(p.kind)) + size;
}

// ─────────────────────────── Dates ───────────────────────────
function clock(when, tz) {
  const d = new Date(when);
  if (isNaN(d)) return '';
  const far = Math.abs(d - Date.now()) > 6 * 864e5;
  const opts = { weekday: 'long', hour: 'numeric', timeZone: tz || undefined, ...(far && { month: 'short', day: 'numeric' }) };
  if (d.getUTCMinutes()) opts.minute = '2-digit';
  return new Intl.DateTimeFormat('en-US', opts).format(d).replace(' at ', ' ');
}
// "expires" is when the notice lapses, which is not when the hazard ends. Say which one it is.
const openEnd = (a, tz) => `No end time given${a.expires ? `; this notice runs to ${clock(a.expires, tz)} and may be renewed` : ''}`;
function span(a, tz) {
  const started = !a.start || new Date(a.start) <= Date.now();
  if (!a.end) return `${started ? 'Now' : `From ${clock(a.start, tz)}`}. ${openEnd(a, tz)}`;
  return started ? `Now until ${clock(a.end, tz)}` : `${clock(a.start, tz)} to ${clock(a.end, tz)}`;
}

// ─────────────────────────── Distance ───────────────────────────
function miles(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 7918 * Math.asin(Math.sqrt(h));
}
function ring(center, mi) {
  const pts = [];
  for (let i = 0; i <= 64; i++) {
    const t = (i / 64) * 2 * Math.PI;
    pts.push([center.lng + (mi / 69.17 / Math.cos(center.lat * Math.PI / 180)) * Math.cos(t), center.lat + (mi / 69) * Math.sin(t)]);
  }
  return { type: 'Polygon', coordinates: [pts] };
}

// ─────────────────────────── Feeds ───────────────────────────
const FEED_NAMES = { wildfires: 'wildfires', heat: 'satellite heat spots', gauges: 'rivers', quakes: 'earthquakes', reports: 'storm reports', volcanoes: 'volcanoes', shelters: 'open shelters' };
const loading = {};
function loadFeed(name, fresh) {
  if (loading[name]) return loading[name];
  if (feeds[name] && !fresh) return Promise.resolve(feeds[name]);
  loading[name] = getFeed(name).then((f) => {
    feeds[name] = f;
    if (mapReady) map.getSource(name)?.setData(f.data);
    return f;
  }).finally(() => { delete loading[name]; });
  return loading[name];
}

// ─────────────────────────── Map ───────────────────────────
function startMap() {
  try {
    if (!TOKEN || !window.mapboxgl) throw new Error('no token or library');
    mapboxgl.accessToken = TOKEN;
    map = new mapboxgl.Map({ container: 'map', style: 'mapbox://styles/mapbox/dark-v11', projection: 'mercator', bounds: US, fitBoundsOptions: { padding: 24 }, attributionControl: false });
  } catch (e) {
    console.error(e);
    $('#map').replaceChildren(el('p', { class: 'map-off' }, 'The map can\'t load in this browser. Alerts and search still work.'));
    $('#chips').hidden = true;
    map = null;
    return;
  }
  map.addControl(new mapboxgl.AttributionControl({ compact: true, customAttribution: 'Radar: Iowa State University' }));
  map.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), 'top-right');
  map.on('load', () => {
    const empty = { type: 'FeatureCollection', features: [] };
    const labels = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    map.addSource('radar', { type: 'raster', tileSize: 256, tiles: [radarURL()], maxzoom: 12 });
    map.addSource('satellite', { type: 'raster', url: 'mapbox://mapbox.satellite', tileSize: 256 });
    map.addSource('focus', { type: 'geojson', data: empty });
    for (const f of new Set(Object.values(GROUPS).flatMap((g) => g.feeds))) map.addSource(f, { type: 'geojson', data: feeds[f]?.data || empty });
    // Draw order: photo, areas, radar, then dots on top.
    const order = ['satellite', 'drought-fill', 'outlook-fill', 'smoke-fill', 'alerts-fill', 'alerts-line', 'radar', 'cone', 'track', 'fire-area',
      'air-dots', 'report-dots', 'heat-dots', 'gauge-dots', 'quake-dots', 'fire-dots', 'shelter-dots', 'volcano-dots', 'storm-points'];
    const all = Object.assign({}, ...Object.values(GROUPS).map((g) => g.layers));
    for (const id of order) {
      const { feed, raster, point, tell, ...spec } = all[id];
      map.addLayer(raster ? { id, type: 'raster', source: raster, paint: { 'raster-opacity': raster === 'radar' ? 0.7 : 1 }, layout: { visibility: 'none' } }
        : { id, source: feed, ...spec, layout: { visibility: 'none' } }, spec.type === 'circle' ? undefined : labels);
    }
    map.addLayer({ id: 'focus-line', type: 'line', source: 'focus', paint: { 'line-color': '#6aabf1', 'line-width': 2 } }, labels);
    mapReady = true;
    syncMap();
    if (info) showOnMap(true);
  });
  map.on('click', onMapClick);
  map.on('mousemove', (e) => { if (mapReady) map.getCanvas().style.cursor = map.queryRenderedFeatures(e.point, { layers: clickable() }).length ? 'pointer' : ''; });
  for (const type of ['mousedown', 'touchstart', 'wheel']) map.on(type, stopFlight);
}
const radarURL = () => `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png?t=${Math.floor(Date.now() / 3e5)}`;

const allLayers = () => Object.entries(GROUPS).flatMap(([g, def]) => Object.entries(def.layers).map(([id, l]) => ({ id, group: g, ...l })));
const clickable = () => allLayers().filter((l) => on.has(l.group) && (l.tell || l.id === 'alerts-fill')).map((l) => l.id);

// Push the current choices (layers on, place, filter) to the map, chips and legend.
function syncMap() {
  drawControls();
  if (!mapReady) return;
  const area = place && info ? ring(info, radius) : null;
  for (const l of allLayers()) {
    map.setLayoutProperty(l.id, 'visibility', on.has(l.group) ? 'visible' : 'none');
    const parts = [];
    if (l.filter) parts.push(l.filter);
    if (l.point && area) parts.push(['within', area]);        // looking at a place: only dots inside its circle
    if (l.feed === 'alerts') {
      if (!on.has('marine')) parts.push(['!', ['get', 'marine']]);
      if (eventFilter) parts.push(['==', ['get', 'event'], eventFilter]);
    }
    if (!l.raster) map.setFilter(l.id, parts.length ? ['all', ...parts] : null);
  }
}

async function toggle(id) {
  on.has(id) ? on.delete(id) : on.add(id);
  syncMap();
  if (!on.has(id)) return;
  const results = await Promise.allSettled(GROUPS[id].feeds.map((f) => loadFeed(f)));
  drawControls(results.every((r) => r.status === 'rejected') && results.length ? `${GROUPS[id].name} couldn't load. Try again in a minute.` : '');
}

function drawControls(problem) {
  const focusId = document.activeElement?.dataset?.layer;
  $('#chips').replaceChildren(
    ...Object.entries(GROUPS).filter(([, g]) => g.chip).map(([id, g]) =>
      el('button', { class: 'chip', type: 'button', 'data-layer': id, 'aria-pressed': String(on.has(id)), onclick: () => toggle(id) }, g.name)),
    el('button', { class: 'chip', type: 'button', 'data-layer': 'more', 'aria-expanded': String(!$('#more').hidden), 'aria-controls': 'more',
      onclick: () => { $('#more').hidden = !$('#more').hidden; drawControls(); } }, 'More'));
  $('#more').replaceChildren(...Object.entries(GROUPS).filter(([, g]) => !g.chip).map(([id, g]) =>
    el('label', {}, el('input', { type: 'checkbox', 'data-layer': id, checked: on.has(id), onchange: () => toggle(id) }), g.name)));
  const rows = [];
  for (const [id, g] of Object.entries(GROUPS)) {
    if (!on.has(id) || !g.legend.length) continue;
    // Skip kinds with nothing inside the circle (smoke is an area, so fire always stays).
    if (place && g.near && id !== 'fire' && !nearbyGroups.has(id)) continue;
    const empty = g.feeds.length && g.feeds.every((f) => feeds[f] && !feeds[f].data.features.length);
    if (empty) { rows.push(el('div', {}, `${g.name}: none right now`)); continue; }
    if (id !== 'alerts' && g.legend.length > 1) rows.push(el('strong', {}, g.name.split(',')[0]));
    rows.push(...g.legend.map(([label, color, dot]) => el('div', {}, el('span', { class: `swatch${dot ? ' dot' : ''}`, style: `background:${color}` }), label)));
  }
  if (problem) rows.unshift(el('div', { role: 'status' }, problem));
  const openKey = $('#legend details')?.open ?? (!place && innerWidth > 820);
  if (rows.length > (innerWidth > 820 ? 8 : 4) && !problem) $('#legend').replaceChildren(el('details', { open: openKey }, el('summary', {}, 'Map key'), ...rows));
  else $('#legend').replaceChildren(...rows);
  if (focusId) document.querySelector(`[data-layer="${focusId}"]`)?.focus({ preventScroll: true });
}

function onMapClick(e) {
  if (!mapReady) return;
  const box = [[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]];
  const tells = Object.fromEntries(allLayers().map((l) => [l.id, l.tell]));
  const dots = map.queryRenderedFeatures(box, { layers: clickable().filter((id) => id !== 'alerts-fill') });
  const areas = on.has('alerts') ? map.queryRenderedFeatures(e.point, { layers: ['alerts-fill'] }) : [];
  if (!dots.length && !areas.length) return;
  const seen = new Set();
  const body = el('div', { class: 'pop' });
  for (const f of dots.slice(0, 4)) {
    const [title, detail, url] = tells[f.layer.id](f.properties);
    if (seen.has(title + detail)) continue;
    seen.add(title + detail);
    body.append(el('div', {}, el('strong', {}, title), el('p', {}, detail), /^https:/.test(url || '') && el('a', { href: url, target: '_blank', rel: 'noopener' }, 'Official page')));
  }
  for (const f of areas.sort((a, b) => b.properties.rank - a.properties.rank)) {
    if (seen.has(f.properties.event) || seen.size >= 5) continue;
    seen.add(f.properties.event);
    body.append(el('div', {}, el('strong', {}, f.properties.event), el('p', {}, f.properties.end ? `Until ${clock(f.properties.end)}` : openEnd(f.properties))));
  }
  if (areas.length && !areas.every((a) => a.properties.marine)) body.append(el('button', { class: 'btn', type: 'button', onclick: () => {
    openPlace({ name: 'This spot', lat: +e.lngLat.lat.toFixed(4), lng: +e.lngLat.lng.toFixed(4) });
  } }, 'What to do here'));
  openPopup(e.lngLat, body);
}
function openPopup(at, body) {
  popup?.remove();
  popup = new mapboxgl.Popup({ maxWidth: '300px', focusAfterOpen: false }).setLngLat(at).setDOMContent(body).addTo(map);
}

function showOnMap(jump) {
  if (!mapReady || !info) return;
  const shape = { type: 'Feature', geometry: ring(info, radius), properties: {} };
  map.getSource('focus').setData(shape);
  const c = shape.geometry.coordinates[0];
  if (jump) map.fitBounds([[Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1]))], [Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))]],
    { padding: innerWidth > 820 ? 60 : 16, pitch: 0, bearing: 0, duration: reduceMotion ? 0 : 1200 });
  syncMap();
}

// ─────────────────────────── 3D flyover ───────────────────────────
let flight = 0, satelliteBefore = false;
function fly() {
  if (!mapReady || !info) return;
  const mine = ++flight;
  popup?.remove();
  if (!map.getSource('dem')) map.addSource('dem', { type: 'raster-dem', url: 'mapbox://mapbox.mapbox-terrain-dem-v1', tileSize: 512, maxzoom: 14 });
  map.setTerrain({ source: 'dem', exaggeration: 1.4 });
  satelliteBefore = on.has('satellite');
  on.add('satellite');
  syncMap();
  $('#stop-fly').hidden = false;
  if (innerWidth <= 820) $('.map-wrap').scrollIntoView({ block: 'start' });
  const at = [info.lng, info.lat];
  const top = info.alerts?.[0];
  openPopup(at, el('div', { class: 'pop' }, el('strong', {}, place.name),
    el('p', {}, !info.alerts ? 'Alerts couldn\'t be checked' : top ? `${top.event}. ${span(top, info.tz)}` : 'No official alerts right now')));
  map.flyTo({ center: at, zoom: 12, pitch: 68, bearing: -30, duration: reduceMotion ? 0 : 6000, essential: true });
  map.once('moveend', () => { if (mine === flight && !reduceMotion) map.rotateTo(150, { duration: 40000, easing: (t) => t }, { orbit: true }); });
}
function stopFlight(e) {
  if ($('#stop-fly').hidden) return;
  if (e?.orbit) return;
  flight++;
  map.stop();
  $('#stop-fly').hidden = true;
  if (!e?.point) endFlight();       // the button returns to the flat map; dragging keeps the 3D view
}
function endFlight() {
  if (!mapReady) return;
  flight++;
  $('#stop-fly').hidden = true;
  popup?.remove();
  if (map.getTerrain()) { map.setTerrain(null); if (!satelliteBefore) on.delete('satellite'); }
  if (info) showOnMap(true); else syncMap();
}

// ─────────────────────────── Saved places (this browser only) ───────────────────────────
function savedPlaces() { try { return JSON.parse(localStorage.getItem('places')) || []; } catch { return []; } }
const placeKey = (p) => p.slug || `${p.lat},${p.lng}`;
const isSaved = (p) => savedPlaces().some((s) => placeKey(s) === placeKey(p));
function setSaved(p, yes) {
  const rest = savedPlaces().filter((s) => placeKey(s) !== placeKey(p));
  const { name, slug, shareSlug, lat, lng, county } = p;
  try { localStorage.setItem('places', JSON.stringify(yes ? [...rest, { name, slug, shareSlug, lat, lng, county }].slice(-8) : rest)); return true; } catch { return false; }
}

const placeQuery = (p) => p.county ? `county=${encodeURIComponent(p.slug)}` : `lat=${p.lat}&lng=${p.lng}`;
async function fetchPlace(p) {
  try { return await (await getJSON(`/api/place?${placeQuery(p)}`)).json(); } catch (e) {
    if (e.status !== 400 || !p.county || p.lat == null) throw e;
    p.county = false;                   // a county our list doesn't have (renamed, for example): use its center
    return fetchPlace(p);
  }
}

// ─────────────────────────── National view ───────────────────────────
function goHome(push = true) {
  visit++;
  place = info = null;
  eventFilter = null;
  if (onBeforePlace) { on = onBeforePlace; onBeforePlace = null; }
  if (push) history.pushState({}, '', '/');
  document.title = 'National Hazard Monitor';
  $('#q').value = '';
  if (mapReady) {
    endFlight();
    map.getSource('focus').setData({ type: 'FeatureCollection', features: [] });
    map.fitBounds(US, { padding: 24, pitch: 0, bearing: 0, duration: reduceMotion ? 0 : 1000 });
  }
  syncMap();
  drawNational(true);
}

const dot = (level) => el('span', { class: `dot-level ${level}`, 'aria-hidden': 'true' });
function placeLink(p, ...kids) {
  return el('a', { class: 'item', href: p.slug ? `/${p.slug}` : '/', onclick: (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault(); openPlace(p);
  } }, ...kids);
}

async function drawNational(fresh) {
  const mine = visit;
  if (fresh) panel.replaceChildren(el('h1', {}, 'Hazards across the US'), el('p', { class: 'quiet' }, 'Checking official alerts… The first visit after a quiet spell can take a minute.'));
  let feed;
  try { feed = await getFeed('national'); } catch (e) {
    console.error(e);
    if (mine === visit) panel.replaceChildren(el('h1', {}, 'Hazards across the US'), unsure('We can\'t load official alerts right now. That doesn\'t mean there are none.', () => drawNational(true)), ...nationalExtras());
    return;
  }
  if (mine !== visit) return;
  const n = feed.data;
  const { warning, watch, advisory } = n.levels;
  const old = !feed.ok || Date.now() - new Date(feed.updated) > 15 * 60000;
  const events = n.events.filter((e) => e.level !== 'statement');
  const open = panel.querySelector('#all-events')?.open;
  const row = (e) => el('li', {}, el('button', { class: 'item', type: 'button', 'aria-pressed': String(eventFilter === e.event), onclick: () => showEvent(e.event) },
    dot(e.level), el('span', { class: 'grow' }, e.event, el('small', {}, e.states.length > 8 ? `${e.states.slice(0, 8).join(', ')} and ${e.states.length - 8} more` : e.states.join(', '))), el('span', { class: 'num' }, num(e.count))));
  panel.replaceChildren(
    el('section', {}, el('h1', {}, 'Hazards across the US'),
      el('div', { class: 'tally' }, ...[['warning', warning], ['watch', watch], ['advisory', advisory]].map(([l, c]) => el('span', {}, el('b', {}, num(c)), c === 1 ? l : l === 'advisory' ? 'advisories' : l === 'watch' ? 'watches' : 'warnings'))),
      el('p', { class: 'quiet' }, 'A warning means act now. A watch means be ready. An advisory means take care.'),
      old && el('p', { class: 'unsure' }, `These alerts are from ${ago(feed.updated)}. We're having trouble getting newer ones, so check weather.gov before relying on them.`),
      el('button', { class: 'btn', type: 'button', onclick: nearMe }, 'Check where I am'), el('p', { id: 'near-note', class: 'quiet', role: 'status', hidden: true })),
    savedSection(),
    n.counties.length ? el('section', {}, el('h2', {}, 'Most serious right now'), el('p', { class: 'quiet' }, 'The highest official alerts, largest counties first.'),
      el('ul', { class: 'list' }, ...n.counties.map((c) => {
        const p = { name: c.name, slug: c.slug, county: / (County|Parish|Borough|Census Area|Municipio|Municipality),/.test(c.name) };
        return el('li', {}, el('div', { class: 'pair' }, countyLink(p, dot(c.level), el('span', { class: 'grow' }, c.name, el('small', {}, `${c.event} for all or part of it`))),
          map && el('button', { type: 'button', 'aria-label': `Fly to ${c.name} in 3D`, onclick: async () => { await openBySlug(p); fly(); } }, 'Fly')));
      }))) : '',
    el('section', {}, el('h2', {}, 'By type'), el('p', { class: 'quiet' }, 'Tap one to see only that on the map.'),
      events.length ? el('ul', { class: 'list' }, ...events.slice(0, 6).map(row)) : el('p', {}, 'No warnings, watches or advisories on land right now.'),
      events.length > 6 && el('details', { id: 'all-events', open }, el('summary', {}, `${events.length - 6} more types`), el('ul', { class: 'list' }, ...events.slice(6).map(row)))),
    document.body.dataset.ai ? aiBox('Summarize this in plain English', '') : '',
    ...nationalExtras());
}
const countyLink = (p, ...kids) => {
  const a = placeLink(p, ...kids);
  a.addEventListener('click', (e) => { if (!(e.metaKey || e.ctrlKey || e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); openBySlug(p); } }, true);
  return a;
};

function showEvent(event) {
  eventFilter = eventFilter === event ? null : event;
  on.add('alerts');
  syncMap();
  for (const b of panel.querySelectorAll('button.item')) if (b.hasAttribute('aria-pressed')) b.setAttribute('aria-pressed', String(b.querySelector('.grow').firstChild.textContent === eventFilter));
  if (!mapReady) return;
  const box = [180, 90, -180, -90];
  const walk = (c) => { if (typeof c[0] === 'number') { if (c[0] < 0) { box[0] = Math.min(box[0], c[0]); box[2] = Math.max(box[2], c[0]); } box[1] = Math.min(box[1], c[1]); box[3] = Math.max(box[3], c[1]); } else c.forEach(walk); };
  for (const f of eventFilter ? feeds.alerts?.data.features || [] : []) if (f.properties.event === event && !f.properties.marine) walk(f.geometry.coordinates);
  map.fitBounds(box[0] < box[2] ? [[box[0], box[1]], [box[2], box[3]]] : US, { padding: 60, maxZoom: 8, duration: reduceMotion ? 0 : 1000 });
}

function savedSection() {
  const saved = savedPlaces();
  if (!saved.length) return '';
  return el('section', {}, el('h2', {}, 'Your places'), el('ul', { class: 'list' }, ...saved.map((p) => {
    const status = el('small', {}, 'Checking…'), mark = dot('statement');
    fetchPlace(p).then((r) => {
      status.textContent = !r.alerts ? 'Couldn\'t check alerts' : r.alerts.length ? r.alerts.map((a) => a.event).filter((x, i, all) => all.indexOf(x) === i).join(', ') : 'No official alerts';
      if (r.alerts?.length) mark.classList.replace('statement', r.alerts[0].level);
    }).catch(() => { status.textContent = 'Couldn\'t check alerts'; });
    return el('li', {}, placeLink(p, mark, el('span', { class: 'grow' }, p.name, status)));
  })));
}

function nationalExtras() {
  return [el('section', {}, el('h2', {}, 'This winter: El Niño'), el('p', {}, 'See what the three strongest past El Niño winters brought to your county. ', el('a', { href: '/el-nino' }, 'Open the El Niño tracker'))), sources()];
}

function sources() {
  const list = el('ul', { class: 'sources' });
  return el('details', { ontoggle: async (e) => {
    if (!e.target.open) return;
    try {
      list.replaceChildren(...(await (await getJSON('/api/status')).json()).map((s) =>
        el('li', {}, el('span', {}, s.label), el('span', { class: s.ok ? '' : 'old' }, s.updated ? (s.ok ? `Checked ${ago(s.updated)}` : `Not updating, last ${ago(s.updated)}`) : 'Not available'))));
    } catch { list.replaceChildren(el('li', {}, 'Couldn\'t load this list.')); }
  } }, el('summary', {}, 'Where this comes from'), list,
  el('p', { class: 'quiet' }, 'This is a student project, not an official warning service. In an emergency, follow local officials and call 911.'));
}

function unsure(text, retry) {
  return el('div', { class: 'unsure', role: 'alert' }, el('p', {}, text),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', onclick: retry }, 'Try again'), el('a', { class: 'btn', href: 'https://www.weather.gov', target: '_blank', rel: 'noopener' }, 'Open weather.gov')));
}

function aiBox(label, query) {
  const box = el('div');
  const button = el('button', { class: 'btn', type: 'button', onclick: async () => {
    button.disabled = true;
    button.textContent = 'Writing…';
    try {
      const { text } = await (await getJSON(`/api/summary${query}`)).json();
      box.replaceChildren(el('div', { class: 'ai' }, el('p', {}, text), el('p', { class: 'quiet' }, 'Written by AI from the official alerts. It can make mistakes, so read the alerts before acting.')));
    } catch {
      box.replaceChildren(el('p', { class: 'quiet' }, 'The summary isn\'t available right now. The official alerts here are complete without it.'));
    }
  } }, label);
  box.append(button);
  return box;
}

// ─────────────────────────── Place view ───────────────────────────
async function openPlace(p, { push = true } = {}) {
  const mine = ++visit;
  endFlight();
  place = p;
  info = null;
  eventFilter = null;
  if (!onBeforePlace) onBeforePlace = new Set(on);
  // Street addresses and "where I am" stay out of the address bar.
  if (push) history.pushState({ place: p }, '', p.slug ? `/${p.slug}` : '/');
  popup?.remove();
  document.title = `${p.name}: weather alerts and hazards`;
  $('#q').value = p.name;
  panel.replaceChildren(back(), el('h1', {}, p.name), el('p', { class: 'quiet' }, 'Checking official alerts…'));
  panel.scrollTop = 0;
  if (innerWidth <= 820) scrollTo({ top: 0 });
  let found;
  try { found = await fetchPlace(p); } catch (e) {
    console.error(e);
    if (mine === visit) panel.replaceChildren(back(), el('h1', {}, p.name), unsure('We can\'t reach our server to check this place. That doesn\'t mean it\'s safe.', () => openPlace(p, { push: false })), sources());
    return;
  }
  if (mine !== visit) return;
  info = found;
  if (!p.slug && !p.shareSlug && found.near) p.shareSlug = slugify(found.near);
  if (p.name === 'This spot' || p.name === 'Where you are') p.sub = found.near && `Near ${found.near}`;
  for (const [id, g] of Object.entries(GROUPS)) if (g.near) on.add(id);
  drawPlace();
  showOnMap(true);
  panel.focus({ preventScroll: true });
  // Show each source as it arrives, so one slow or broken feed can't hold up the rest.
  const names = [...new Set(allLayers().filter((l) => GROUPS[l.group].near).map((l) => l.feed))];
  pending = new Set(names);
  for (const f of names) loadFeed(f).catch(() => {}).then(() => { if (mine === visit) { pending.delete(f); drawNearby(); } });
}

// County pages already carry their exact code; anything else is geocoded from its name.
async function openBySlug(p, opts) {
  if (p.county) return openPlace(p, opts);
  const mine = ++visit;
  panel.replaceChildren(back(), el('h1', {}, p.name), el('p', { class: 'quiet' }, 'Finding this place…'));
  let hits;
  try { hits = await geocode(p.name, { types: 'place,locality,district' }); } catch {
    if (mine === visit) panel.replaceChildren(back(), el('h1', {}, p.name), unsure('We couldn\'t look up this place.', () => openBySlug(p, opts)));
    return;
  }
  if (mine !== visit) return;
  const hit = hits.find((h) => h.slug === p.slug);
  if (hit) return openPlace(hit, opts);
  // Never show another town's alerts under a link that doesn't match it: ask instead.
  const close = hits.filter((h) => h.slug && h.state === p.slug.slice(-2).toUpperCase()).slice(0, 3);
  panel.replaceChildren(back(), el('h1', {}, p.name), el('p', {}, `We couldn't find this exact place. ${close.length ? 'Did you mean one of these?' : 'Check the spelling, or search above.'}`),
    close.length ? el('ul', { class: 'list' }, ...close.map((h) => el('li', {}, placeLink(h, h.name)))) : '');
}

const back = () => el('button', { class: 'link', type: 'button', onclick: () => goHome() }, '← Whole country');

function drawPlace() {
  const p = place, r = info, tz = r.tz;
  const list = r.alerts || [];
  const saveBtn = el('button', { class: 'btn', type: 'button', 'aria-pressed': String(isSaved(p)), onclick: () => {
    const yes = !isSaved(p);
    if (!setSaved(p, yes)) { saveBtn.textContent = 'Can\'t save in this browser'; return; }
    saveBtn.textContent = yes ? 'Saved' : 'Save place';
    saveBtn.setAttribute('aria-pressed', String(yes));
  } }, isSaved(p) ? 'Saved' : 'Save place');
  const c = r.county;
  panel.replaceChildren(
    el('section', {}, back(), el('h1', {}, p.name), p.sub && el('p', { class: 'quiet' }, p.sub),
      r.whole_county && list.length > 1 && el('p', { class: 'quiet' }, 'These cover parts of the county. Search a town for its exact alerts.')),
    el('section', { 'aria-label': 'Official alerts' },
      !r.covered ? el('div', { class: 'unsure' }, el('p', {}, 'The National Weather Service doesn\'t cover this spot, so we can\'t show alerts or a forecast.'))
        : !r.alerts ? unsure('We couldn\'t check official alerts for this place just now. That doesn\'t mean there are none.', () => openPlace(p, { push: false }))
          : list.length ? list.map((a) => alertCard(a, tz)) : el('div', { class: 'calm' }, el('h2', {}, 'No official alerts right now'), el('p', { class: 'quiet' }, `National Weather Service, checked ${new Intl.DateTimeFormat('en-US', { timeStyle: 'short', timeZone: tz || undefined }).format(new Date(r.checked))}`)),
      r.ai && aiBox('Summarize in plain English', `?${placeQuery(p)}`)),
    r.covered ? el('section', {}, el('h2', {}, 'Next 3 days'), r.forecast?.length ? el('div', { class: 'days' }, ...r.forecast.map(dayCard)) : el('p', { class: 'quiet' }, 'The forecast isn\'t available right now.')) : '',
    el('section', { id: 'nearby' }, el('h2', {}, 'Also nearby'), el('p', { class: 'quiet' }, 'Checking fires, rivers, earthquakes and storm reports…')),
    el('div', { class: 'row' }, saveBtn, (p.slug || p.shareSlug) && el('button', { class: 'btn', type: 'button', onclick: share }, 'Share'), map && el('button', { class: 'btn', type: 'button', onclick: fly }, 'Fly over in 3D')),
    c ? el('section', {}, el('h2', {}, `About ${c.name}`),
      c.disasters.length ? el('p', {}, `Federal disaster or emergency declared here in the last 90 days: ${c.disasters.slice(0, 3).map((d) => `${d.title} (${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(d.date))})`).join(', ')}.`) : '',
      c.past.ravg ? el('p', {}, `In the three strongest past El Niño winters (1982-83, 1997-98 and 2015-16), rain and snow here were ${c.past.r1982}%, ${c.past.r1997}% and ${c.past.r2015}% of normal. `, el('a', { href: `/el-nino#${c.fips}` }, 'See the history')) : '',
      c.risk ? el('details', {}, el('summary', {}, 'Long-term risk'), el('p', {}, `FEMA rates the county's overall risk "${c.risk.rating?.toLowerCase()}". This is history, not today's danger. Biggest expected yearly losses:`),
        el('ul', { class: 'near' }, ...c.risk.top.map((t) => el('li', {}, `${t.name}: $${new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 2 }).format(t.loss)} a year`)))) : '') : '',
    sources());
}

function alertCard(a, tz) {
  return el('article', { class: `alert ${a.level}` },
    el('header', {}, el('h3', {}, a.event), el('p', {}, span(a, tz))),
    el('div', { class: 'body' }, el('p', {}, a.what),
      a.impacts && el('div', {}, el('h4', {}, 'What it could do'), el('p', {}, a.impacts)),
      a.todo && el('div', {}, el('h4', {}, 'What to do'), ...a.todo.split('\n\n').slice(0, 3).map((t) => el('p', {}, t))),
      el('details', {}, el('summary', {}, 'Full official text'), el('p', {}, `${a.sender}\n${a.area}\n\n${a.text}${a.todo ? `\n\n${a.todo}` : ''}`))));
}

function dayCard(d) {
  const date = new Date(`${d.date}T12:00:00Z`);
  return el('div', { class: 'day' }, el('strong', {}, new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(date)),
    el('b', {}, [d.high, d.low].filter((t) => t != null).map((t) => `${t}°`).join(' / ')), el('span', {}, d.text),
    d.rain >= 20 && el('span', {}, `${d.rain}% chance`), el('span', {}, `Wind ${d.wind.replace(' to ', '–')}`));
}

function drawNearby() {
  const box = $('#nearby');
  if (!box || !info) return;
  const layers = allLayers().filter((l) => l.point);
  const names = [...new Set(layers.map((l) => l.feed))];
  const missing = names.filter((f) => !feeds[f] && !pending.has(f)).map((f) => FEED_NAMES[f]);
  const waiting = names.some((f) => pending.has(f));
  nearbyGroups = new Set();
  const hits = [];
  let heat = 0;
  for (const l of layers) {
    for (const f of feeds[l.feed]?.data.features || []) {
      if (f.geometry.type !== 'Point') continue;
      const [lng, lat] = f.geometry.coordinates;
      const d = miles(info, { lat, lng });
      if (d > radius) continue;
      nearbyGroups.add(l.group);
      if (l.feed === 'heat') { heat++; continue; }
      const [title, detail] = l.tell(f.properties);
      hits.push({ d, title, detail, lng, lat });
    }
  }
  hits.sort((a, b) => a.d - b.d);
  const items = hits.map((h) => el('li', {}, el('button', { class: 'link', type: 'button', onclick: () => {
    if (!mapReady) return;
    map.flyTo({ center: [h.lng, h.lat], zoom: Math.max(map.getZoom(), 9), duration: reduceMotion ? 0 : 900 });
    openPopup([h.lng, h.lat], el('div', { class: 'pop' }, el('strong', {}, h.title), el('p', {}, h.detail)));
    if (innerWidth <= 820) scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  } }, h.title), el('small', {}, `${h.d < 1 ? 'Less than a mile' : `${num(h.d)} mile${num(h.d) === '1' ? '' : 's'}`} away. ${h.detail}`)));
  const select = el('select', { 'aria-label': 'Distance', onchange: (e) => { radius = +e.target.value; drawNearby(); showOnMap(true); $('#nearby select').focus(); } },
    ...[10, 25, 50, 100, 200].map((m) => el('option', { value: m, selected: m === radius }, `${m} miles`)));
  const stale = names.some((f) => feeds[f] && !feeds[f].ok);
  box.replaceChildren(el('div', { class: 'head-row' }, el('h2', {}, 'Also nearby'), select),
    items.length ? el('ul', { class: 'near' }, ...items.slice(0, 6)) : el('p', { class: 'quiet' }, waiting ? 'Checking fires, rivers, earthquakes and storm reports…' : `Nothing else found within ${radius} miles.`),
    items.length > 6 ? el('details', {}, el('summary', {}, `${items.length - 6} more`), el('ul', { class: 'near' }, ...items.slice(6))) : '',
    heat ? el('p', { class: 'quiet' }, `Satellites also saw ${heat} heat spot${heat === 1 ? '' : 's'}. These may be fires, controlled burns or factories.`) : '',
    missing.length ? el('p', { class: 'quiet' }, `Not checked, because the data isn't available: ${missing.join(', ')}.`) : '',
    stale ? el('p', { class: 'quiet' }, 'Some of this is older than usual. See "Where this comes from".') : '');
  drawControls();
}

async function share(e) {
  const button = e.currentTarget;
  const url = `${location.origin}/${place.slug || place.shareSlug}`;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) { try { await navigator.share({ title: document.title, url }); } catch { /* closed the share sheet */ } return; }
  try { await navigator.clipboard.writeText(url); button.textContent = 'Link copied'; } catch { button.replaceWith(el('input', { class: 'btn', readonly: true, value: url, 'aria-label': 'Link to this place' })); }
}

function nearMe() {
  const note = $('#near-note');
  const say = (t) => { if (note) { note.textContent = t; note.hidden = false; } };
  if (!navigator.geolocation) { say('This browser can\'t share your location. Search for your town instead.'); return; }
  say('Finding you…');
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => openPlace({ name: 'Where you are', lat: +coords.latitude.toFixed(4), lng: +coords.longitude.toFixed(4) }),
    (err) => say(err.code === 1 ? 'Location is turned off for this site. Search for your town instead.' : 'We couldn\'t find you. Search for your town instead.'),
    { timeout: 10000, maximumAge: 300000 });
}

// ─────────────────────────── Start ───────────────────────────
function route(p, opts) { if (p) openBySlug(p, opts); else goHome(false); }

setupSearch((p) => openPlace(p));
$('.brand').addEventListener('click', (e) => { if (!e.metaKey && !e.ctrlKey) { e.preventDefault(); goHome(); } });
$('#stop-fly').addEventListener('click', () => stopFlight());
addEventListener('keydown', (e) => { if (e.key === 'Escape') { stopFlight(); if (!$('#more').hidden) { $('#more').hidden = true; drawControls(); } } });
addEventListener('popstate', (e) => { if (e.state?.place) openPlace(e.state.place, { push: false }); else if (location.pathname === '/') goHome(false); else location.reload(); });

startMap();
const start = JSON.parse($('#start-place').textContent);
route(start, { push: false });
loadFeed('alerts').then(() => drawControls()).catch(() => drawControls('Alert areas couldn\'t load on the map.'));

// Keep an open tab current. Skips hidden tabs, and catches up when one is opened again.
let lastRefresh = Date.now();
async function keepFresh() {
  if (document.hidden || Date.now() - lastRefresh < 170000) return;
  lastRefresh = Date.now();
  const mine = visit;
  if (mapReady) map.getSource('radar').setTiles([radarURL()]);
  await Promise.allSettled(Object.keys(feeds).map((f) => loadFeed(f, true)));
  if (mine !== visit) return;
  if (!place) { drawNational(false); return; }
  if (!info || panel.querySelector('details[open]') || panel.contains(document.activeElement) && document.activeElement !== panel) return;
  try {
    const found = await fetchPlace(place);
    if (mine === visit) { info = found; drawPlace(); drawNearby(); }
  } catch { /* keep what's shown; its "checked" time tells its age */ }
}
setInterval(keepFresh, 30000);
document.addEventListener('visibilitychange', keepFresh);
