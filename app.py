"""National All-Hazards Monitor
Author: Lucas Zukrow | GSP318 | Cal Poly Humboldt

Flask app. A background thread pulls public hazard feeds into `store`; the pages in
templates/ and static/ read them through /api/*. Plain threads only (gunicorn gthread):
an earlier gevent setup froze the whole server once, waiting on a lock it couldn't switch away from.

The rule everything here follows: never let "we couldn't check" look like
"nothing is happening". A failed refresh keeps the last good data and its
timestamp, and a feed that has never loaded answers 503, not an empty list.
"""

import datetime
import hashlib
import html
import json
import os
import re
import sys
import tempfile
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor

import requests
from flask import Flask, Response, abort, jsonify, redirect, render_template, request

try:                       # local dev only; Render sets real environment variables
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass


sys.stdout.reconfigure(line_buffering=True)     # or refresh errors never reach Render's log


def _env(name, default=""):
    # .strip(): Render stores pasted values with a trailing newline, which breaks URLs.
    return os.environ.get(name, default).strip()


MAPBOX_TOKEN = _env("MAPBOX_TOKEN")
FIRMS_KEY = _env("FIRMS_KEY")
AIRNOW_KEY = _env("AIRNOW_KEY")
GROQ_API_KEY = _env("GROQ_API_KEY")
GROQ_MODELS = [m for m in (_env("GROQ_MODEL"), "openai/gpt-oss-120b", "openai/gpt-oss-20b") if m]
SENDGRID_API_KEY = _env("SENDGRID_API_KEY")
ALERT_EMAIL = _env("ALERT_EMAIL")

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE_FILE = os.path.join(tempfile.gettempdir(), "hazard_cache_v2.json")
NWS_API = "https://api.weather.gov"
NOAA_MAPS = "https://mapservices.weather.noaa.gov"
WFIGS = "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services"
# weather.gov rejects requests without a User-Agent.
HEADERS = {"User-Agent": "hazard-monitor/2.0"}

app = server = Flask(__name__)


# ─────────────────────────────────────────────
# SMALL HELPERS
# ─────────────────────────────────────────────
def utcnow():
    return datetime.datetime.now(datetime.timezone.utc)


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def redact(text):
    """Strip secrets out of error text (FIRMS and AirNow put their keys in the URL)."""
    text = str(text)
    for secret in (FIRMS_KEY, AIRNOW_KEY, GROQ_API_KEY, SENDGRID_API_KEY):
        if len(secret) >= 8:
            text = text.replace(secret, "[key]")
    return text


def get(url, timeout=25, **kw):
    r = requests.get(url, timeout=timeout, headers=HEADERS, **kw)
    r.raise_for_status()
    return r


def get_json(url, timeout=25, **kw):
    data = get(url, timeout, **kw).json()
    if isinstance(data, dict) and "error" in data:     # ArcGIS reports errors with HTTP 200
        raise RuntimeError(f"service error: {data['error']}")
    return data


def get_features(url, timeout=25, **params):
    """GeoJSON features from an ArcGIS layer's /query endpoint."""
    q = {"where": "1=1", "outFields": "*", "outSR": "4326", "f": "geojson", **params}
    return get_json(url + "/query", timeout, params=q)["features"]


def fc(features):
    return {"type": "FeatureCollection", "features": features}


def point(lng, lat, **props):
    return {"type": "Feature", "geometry": {"type": "Point", "coordinates": [float(lng), float(lat)]},
            "properties": props}


def thin(geom, digits=2):
    """Round a polygon's coordinates and drop the points and rings that collapse."""
    def ring(points):
        out = []
        for p in points:
            q = [round(p[0], digits), round(p[1], digits)]
            if not out or q != out[-1]:
                out.append(q)
        return out if len(out) >= 4 else None

    polys = [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]
    kept = []
    for poly in polys:
        rings = [ring(r) for r in poly]
        if rings and rings[0]:
            kept.append([r for r in rings if r])
    return {"type": "MultiPolygon", "coordinates": kept} if kept else None


# ─────────────────────────────────────────────
# COUNTIES (built by scripts/build_county_data.py)
# ─────────────────────────────────────────────
with open(os.path.join(HERE, "static", "counties.geojson")) as fh:
    COUNTIES = {f["properties"]["f"]: f for f in json.load(fh)["features"]}
with open(os.path.join(HERE, "static", "nri_counties.json")) as fh:
    NRI = json.load(fh)

# New county codes → the codes our shapes use.
FIPS_ALIAS = {"02063": "02261", "02066": "02261", "02158": "02270", "46102": "46113"}
FIPS_UNALIAS = {"02270": "02158", "46113": "46102", "02261": "02063"}
STATE_FIPS = {f["properties"]["s"]: fips[:2] for fips, f in COUNTIES.items()}


def county_center(fips):
    """Middle of the county's biggest polygon (good enough to aim a camera at)."""
    geom = COUNTIES[fips]["geometry"]
    polys = [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]
    ring = max((p[0] for p in polys), key=len)
    area = cx = cy = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        cross = x1 * y2 - x2 * y1
        area += cross
        cx += (x1 + x2) * cross
        cy += (y1 + y2) * cross
    if not area:
        return ring[0]
    return [round(cx / (3 * area), 4), round(cy / (3 * area), 4)]


def county_title(fips):
    p = COUNTIES[fips]["properties"]
    suffix = {"County": " County", "Parish": " Parish", "Borough": " Borough", "CA": " Census Area",
              "Cty&Bor": " Borough", "Muno": " Municipio", "Muny": " Municipality"}.get(p["k"], "")
    return f"{p['n']}{suffix}, {p['s']}"


def slugify(text):
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", text.replace("'", "").replace(".", "")).strip("-")


# "king-county-wa" -> "53033". Independent cities have no suffix and are treated as towns.
COUNTY_SLUGS = {slugify(county_title(f)): f for f, c in COUNTIES.items() if c["properties"]["k"] not in ("", "city")}


# ─────────────────────────────────────────────
# FEED STORE
# ─────────────────────────────────────────────
store = {}          # name -> {"data", "body", "updated" (iso), "ok" (last refresh worked)}
store_lock = threading.RLock()


def put(name, data, updated=None):
    body = json.dumps(data, separators=(",", ":")).encode()     # serialize once, serve many times
    with store_lock:
        store[name] = {"data": data, "body": body, "ok": True, "updated": updated or iso(utcnow())}


def data_of(name, default=None):
    entry = store.get(name)
    return entry["data"] if entry else default


def age_minutes(name):
    entry = store.get(name)
    if not entry:
        return None
    t = datetime.datetime.strptime(entry["updated"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
    return (utcnow() - t).total_seconds() / 60


# ─────────────────────────────────────────────
# NWS ALERTS
# ─────────────────────────────────────────────
MARINE = {"AM", "AN", "GM", "LC", "LE", "LH", "LM", "LO", "LS", "PH", "PK", "PM", "PS", "PZ", "SL"}
SEVERITY = {"Extreme": 4, "Severe": 3, "Moderate": 2, "Minor": 1}
LEVEL = {"warning": 3, "watch": 2, "advisory": 1, "statement": 0}


def alert_level(event):
    last = event.rsplit(" ", 1)[-1].lower()
    return last if last in LEVEL else "statement"


SECTION = re.compile(r"(?:^|\n)\s*\*?\s*(WHAT|WHERE|WHEN|IMPACTS?|HAZARD|SOURCE|ADDITIONAL DETAILS)\.\.\.")


def parse_sections(text):
    """Split an NWS bulletin into {"what", "when", "impacts", ...}. Unknown layouts give {}."""
    parts = SECTION.split(text or "")
    out = {}
    for name, body in zip(parts[1::2], parts[2::2]):
        key = {"IMPACT": "impacts", "HAZARD": "what"}.get(name, name.lower())
        # A blank line ends a section only when the next thing isn't more of the same bullet.
        out.setdefault(key, unwrap(re.split(r"\n\s*\n(?!\s*-)", body.strip())[0]))
    return out


def unwrap(text):
    """Undo the bulletins' 70-column line wrapping but keep paragraph breaks."""
    paras = re.split(r"\n\s*\n", (text or "").strip())
    return "\n\n".join(re.sub(r"\s*\n\s*", " ", p).strip() for p in paras)


def clip(text, limit):
    """Shorten at a word and show that something was cut."""
    text = text or ""
    return text if len(text) <= limit else text[:limit].rsplit(" ", 1)[0] + "…"


def slim_alert(p):
    geo = p.get("geocode") or {}
    zones = [z[:2] for z in geo.get("UGC", [])]
    sec = parse_sections(p.get("description"))
    what = sec.get("what") or clip(unwrap(p.get("description")), 400) or p.get("headline") or ""
    level = alert_level(p["event"])
    return {
        "id": p["id"], "event": p["event"], "level": level, "severity": p.get("severity", "Unknown"),
        "rank": SEVERITY.get(p.get("severity"), 0) * 10 + LEVEL[level],
        "area": p.get("areaDesc", ""), "what": what, "impacts": sec.get("impacts", ""),
        "todo": unwrap(p.get("instruction")), "text": unwrap(p.get("description")),
        "start": p.get("onset") or p.get("effective"), "end": p.get("ends"),
        "expires": p.get("expires"),        # when this notice lapses, NOT when the hazard ends
        "sender": p.get("senderName", ""), "vtec": (p.get("parameters") or {}).get("VTEC", [""])[0],
        "marine": bool(zones) and all(z in MARINE for z in zones),
        "states": sorted(set(zones) - MARINE),
        "fips": sorted({FIPS_ALIAS.get(s[1:], s[1:]) for s in geo.get("SAME", [])} & set(COUNTIES)),
    }


def slim_alerts(features):
    live = [f["properties"] for f in features
            if f["properties"].get("status") == "Actual" and f["properties"].get("messageType") != "Cancel"]
    return sorted((slim_alert(p) for p in live), key=lambda a: -a["rank"])


def polygons(geom):
    return [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"]


_shapes = {}        # CAP id -> exact polygons, kept between refreshes
_retry_soon = set() # feeds that worked but came back incomplete


def fetch_alerts():
    """Text and county codes come from the NWS API; shapes from NOAA's map service.
    They share the CAP id. (Layer 1 is the full set; layer 0 only has storm-based polygons.)

    The map service is sometimes empty for a minute while it reloads, so the text is saved
    first, the last known shapes are reused, and county outlines fill any gap."""
    alerts = slim_alerts(get_json(f"{NWS_API}/alerts/active")["features"])
    put("alert_list", alerts)
    put("national", summarize(alerts))
    email_new_alerts(alerts)

    fresh = {}
    try:
        for f in get_features(f"{NOAA_MAPS}/eventdriven/rest/services/WWA/watch_warn_adv/MapServer/1",
                              timeout=40, outFields="cap_id", maxAllowableOffset="0.015", geometryPrecision="2"):
            if f.get("geometry"):
                fresh.setdefault(f["properties"]["cap_id"], []).extend(polygons(f["geometry"]))
    except Exception as e:
        print(f"  alert shapes: {redact(e)}")
    ids = {a["id"] for a in alerts}
    for old in set(_shapes) - ids:
        del _shapes[old]
    _shapes.update({i: p for i, p in fresh.items() if i in ids})
    if alerts and not fresh:
        print("  alert shapes: none returned, trying again shortly")
        _retry_soon.add("alerts")

    features = []
    for a in reversed(alerts):                  # most serious drawn last, on top
        exact = a["id"] in _shapes
        shape = _shapes[a["id"]] if exact else [p for f in a["fips"] if not a["marine"]
                                                for p in polygons(COUNTIES[f]["geometry"])]
        if shape:
            features.append({"type": "Feature", "geometry": {"type": "MultiPolygon", "coordinates": shape},
                             "properties": {"exact": exact, **{k: a[k] for k in
                                                                ("id", "event", "level", "rank", "area", "end", "expires", "marine")}}})
    return fc(features)


def summarize(alerts):
    land = [a for a in alerts if not a["marine"]]
    events, counties = {}, {}
    for a in land:
        e = events.setdefault(a["event"], {"event": a["event"], "level": a["level"], "rank": a["rank"],
                                           "count": 0, "states": set()})
        e["count"] += 1
        e["rank"] = max(e["rank"], a["rank"])
        e["states"].update(a["states"])
        if a["level"] == "warning":
            for fips in a["fips"]:
                if fips not in counties or a["rank"] > counties[fips]["rank"]:
                    counties[fips] = a
    top = sorted(counties, key=lambda f: (-counties[f]["rank"], -COUNTIES[f]["properties"]["p"]))[:6]
    return {
        "land": len(land), "marine": len(alerts) - len(land),
        "levels": {lv: sum(a["level"] == lv for a in land) for lv in LEVEL},
        "events": [{**e, "states": sorted(e["states"])}
                   for e in sorted(events.values(), key=lambda e: (-e["rank"], -e["count"]))],
        "counties": [{"fips": f, "name": county_title(f), "event": counties[f]["event"], "level": counties[f]["level"],
                      "slug": slugify(county_title(f))} for f in top],
    }


# ─────────────────────────────────────────────
# OTHER FEEDS — each returns GeoJSON or raises
# ─────────────────────────────────────────────
def fetch_quakes():
    out = []
    for f in get_json("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson")["features"]:
        p, c = f["properties"], f["geometry"]["coordinates"]
        if p.get("mag") is None:
            continue
        out.append(point(c[0], c[1], id=f["id"], mag=p["mag"], place=p.get("place") or "Unknown location",
                         depth=c[2], time=p.get("time"), url=p.get("url")))
    return fc(out)


def fetch_wildfires():
    """Wildfires from the interagency system: a point for each incident plus mapped outlines.

    Small fires often stay open in the system for months after they're out, so "not marked out"
    isn't enough. Keep a fire only if it was found, or had a situation report (ICS-209), in the
    last 14 days. Planned burns share the outline layer, so ask for wildfires (WF) only."""
    recent = (time.time() - 14 * 86400) * 1000

    def burning(p, pre=""):
        contained = p[pre + "PercentContained"]
        latest = max(p[pre + "FireDiscoveryDateTime"] or 0, p[pre + "ICS209ReportDateTime"] or 0)
        return p[pre + "FireOutDateTime"] is None and (contained is None or contained < 100) and latest > recent

    fields = "PercentContained,FireOutDateTime,FireDiscoveryDateTime,ICS209ReportDateTime"
    out = []
    for f in get_features(f"{WFIGS}/WFIGS_Interagency_Perimeters_Current/FeatureServer/0",
                          where="attr_IncidentTypeCategory='WF' AND attr_IncidentSize >= 10",
                          outFields=",".join("attr_" + x for x in fields.split(",")),
                          maxAllowableOffset="0.005", geometryPrecision="3"):
        if f.get("geometry") and burning(f["properties"], "attr_"):
            out.append({"type": "Feature", "geometry": f["geometry"], "properties": {"kind": "outline"}})
    for f in get_features(f"{WFIGS}/WFIGS_Incident_Locations_Current/FeatureServer/0",
                          # Unsized entries are mostly routine dispatch calls that never became fires.
                          where="IncidentTypeCategory='WF' AND IncidentSize >= 10",
                          outFields="IncidentName,IncidentSize," + fields):
        p = f["properties"]
        if f.get("geometry") and burning(p):
            lng, lat = f["geometry"]["coordinates"][:2]
            out.append(point(lng, lat, kind="fire", name=(p["IncidentName"] or "Unnamed").title(),
                             acres=round(p["IncidentSize"]), contained=p["PercentContained"],
                             found=p["FireDiscoveryDateTime"], reported=p["ICS209ReportDateTime"]))
    return fc(out)


def fetch_heat():
    """NASA satellite heat spots. A heat spot is NOT a confirmed fire: factories, landfills and
    sun glint set them off, so drop low-confidence and very weak ones (under 5 MW)."""
    if not FIRMS_KEY:
        raise RuntimeError("FIRMS_KEY is not set")
    out, seen, worked = [], set(), 0
    for sat in ("VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT", "MODIS_NRT"):
        try:
            text = get(f"https://firms.modaps.eosdis.nasa.gov/api/area/csv/{FIRMS_KEY}/{sat}/-125,24,-66,50/2").text
        except requests.RequestException as e:
            print(f"  FIRMS {sat}: {redact(e)}")
            continue
        lines = text.strip().splitlines()
        head = lines[0].split(",") if lines else []
        if "latitude" not in head:
            continue                                   # e.g. "Invalid MAP_KEY."
        worked += 1
        for line in lines[1:]:
            row = dict(zip(head, line.split(",")))
            try:
                lat, lng, frp = float(row["latitude"]), float(row["longitude"]), float(row["frp"])
            except (KeyError, ValueError):
                continue
            conf = row.get("confidence", "")
            low = conf == "l" or (conf.isdigit() and int(conf) < 30)
            key = (round(lat, 2), round(lng, 2))
            if low or frp < 5 or key in seen:
                continue
            seen.add(key)
            hhmm = row.get("acq_time", "0").zfill(4)
            out.append(point(lng, lat, frp=frp, time=f"{row.get('acq_date')}T{hhmm[:2]}:{hhmm[2:]}:00Z"))
    if not worked:
        raise RuntimeError("no satellite returned data (check FIRMS_KEY)")
    return fc(out)


def fetch_smoke():
    url = ("https://services2.arcgis.com/C8EMgrsFcRFL6LrL/arcgis/rest/services/"
           "NOAA_Satellite_Smoke_Detection_(v1)/FeatureServer/0")
    feats = get_features(url, outFields="Density", maxAllowableOffset="0.03", geometryPrecision="2")
    return fc([{"type": "Feature", "geometry": f["geometry"],
                "properties": {"density": f["properties"]["Density"]}} for f in feats if f.get("geometry")])


def fetch_gauges():
    feats = get_features(f"{NOAA_MAPS}/eventdriven/rest/services/water/riv_gauges/MapServer/0",
                         where="status IN ('action','minor','moderate','major')", resultRecordCount="2000",
                         outFields="status,location,waterbody,state,url,observed,flood,units,obstime")
    return fc([{"type": "Feature", "geometry": f["geometry"], "properties": {
        **f["properties"], "time": (f["properties"].get("obstime") or "").replace(" ", "T") + "Z"}}     # UTC
        for f in feats if f.get("geometry")])


def fetch_outlook():
    feats = get_json("https://www.spc.noaa.gov/products/outlook/day1otlk_cat.nolyr.geojson")["features"]
    # On quiet days SPC sends one placeholder with an empty geometry.
    return fc([{"type": "Feature", "geometry": f["geometry"], "properties": {"label": f["properties"].get("LABEL")}}
               for f in feats if (f.get("geometry") or {}).get("coordinates")])


# Report types worth showing, with the minimum size that counts (None = always).
REPORTS = {"TORNADO": None, "FUNNEL CLOUD": None, "HAIL": None, "TSTM WND GST": None, "TSTM WND DMG": None,
           "FLASH FLOOD": None, "FLOOD": None, "COASTAL FLOOD": None, "DEBRIS FLOW": None, "LIGHTNING": None,
           "ICE STORM": None, "FREEZING RAIN": None, "BLIZZARD": None, "AVALANCHE": None, "WILDFIRE": None,
           "NON-TSTM WND DMG": None, "NON-TSTM WND GST": 58, "SNOW": 6, "HEAVY SNOW": 6, "HEAVY RAIN": 2}


def fetch_reports():
    out = []
    for f in get_json("https://mesonet.agron.iastate.edu/geojson/lsr.php?hours=24&wfo=all")["features"]:
        p = f["properties"]
        kind = (p.get("typetext") or "").upper()
        size = p.get("magf")
        if kind not in REPORTS or not f.get("geometry"):
            continue
        if REPORTS[kind] is not None and (size or 0) < REPORTS[kind]:
            continue
        lng, lat = f["geometry"]["coordinates"][:2]
        out.append(point(lng, lat, kind=kind, size=size, unit=p.get("unit") or "", city=p.get("city") or "",
                         state=p.get("state") or "", time=p.get("valid"), remark=clip(p.get("remark"), 200)))
    return fc(out)


def fetch_hurricanes():
    """Cone, track and forecast points for each active storm. NHC gives every storm a slot
    (AT1, EP2, ...) and the map service has a fixed set of layers per slot."""
    storms = get_json("https://www.nhc.noaa.gov/CurrentStorms.json").get("activeStorms") or []
    if not storms:
        return fc([])
    base = f"{NOAA_MAPS}/tropical/rest/services/tropical/NHC_tropical_weather/MapServer"
    layers = {l["name"]: l["id"] for l in get_json(base + "?f=json")["layers"]}
    out = []
    for s in storms:
        name = f"{s.get('classification', '')} {s.get('name', 'Storm')}".strip()
        for part, suffix in (("cone", "Forecast Cone"), ("track", "Forecast Track"), ("point", "Forecast Points")):
            layer = layers.get(f"{s.get('binNumber')} {suffix}")
            if layer is None:
                print(f"  NHC: no '{suffix}' layer for {name} ({s.get('binNumber')})")
                continue
            for f in get_features(f"{base}/{layer}"):
                if f.get("geometry"):
                    p = f["properties"]
                    out.append({"type": "Feature", "geometry": f["geometry"], "properties": {
                        "part": part, "storm": name, "wind": p.get("maxwind"), "when": p.get("datelbl")}})
    return fc(out)


def fetch_air():
    if not AIRNOW_KEY:
        raise RuntimeError("AIRNOW_KEY is not set")
    now = utcnow()      # AirNow runs 1-2 hours behind, so ask for a 3-hour window
    rows = get_json("https://www.airnowapi.org/aq/data/", params={
        "startDate": (now - datetime.timedelta(hours=3)).strftime("%Y-%m-%dT%H"),
        "endDate": now.strftime("%Y-%m-%dT%H"), "parameters": "PM25,OZONE", "BBOX": "-125,24,-66,50",
        "dataType": "A", "format": "application/json", "verbose": "0", "monitorType": "2", "API_KEY": AIRNOW_KEY})
    if not isinstance(rows, list):
        raise RuntimeError(f"AirNow said: {str(rows)[:200]}")
    best = {}
    for r in rows:
        aqi = r.get("AQI")
        if r.get("Latitude") and r.get("Longitude") and aqi is not None and aqi >= 0:
            key = (round(r["Latitude"], 3), round(r["Longitude"], 3))
            if aqi > best.get(key, {"AQI": -1})["AQI"]:
                best[key] = r
    return fc([point(lng, lat, aqi=r["AQI"], what=r.get("Parameter", "")) for (lat, lng), r in best.items()])


def fetch_drought():
    feats = get_json("https://droughtmonitor.unl.edu/data/json/usdm_current.json", timeout=60)["features"]
    out = []
    for f in feats:
        geom = thin(f["geometry"])      # 14 MB as published; about 1 MB after thinning
        if geom:
            out.append({"type": "Feature", "geometry": geom, "properties": {"dm": f["properties"]["DM"]}})
    return fc(out)


def fetch_shelters():
    feats = get_features("https://gis.fema.gov/arcgis/rest/services/NSS/OpenShelters/MapServer/0",
                         resultRecordCount="2000")
    return fc([{"type": "Feature", "geometry": f["geometry"], "properties": {
        "name": f["properties"].get("shelter_name") or "Open shelter",
        "address": ", ".join(filter(None, (f["properties"].get(k) for k in ("address", "city", "state"))))}}
        for f in feats if f.get("geometry")])


def fetch_volcanoes():
    """US volcanoes above normal alert level. The list has no coordinates, so read each notice."""
    out, failed = [], 0
    for v in get_json("https://volcanoes.usgs.gov/hans-public/api/volcano/getElevatedVolcanoes") or []:
        try:
            sections = get_json(v["notice_data"]).get("notice_sections") or []
            # One notice can cover several volcanoes; match on the volcano number.
            s = next(x for x in sections if str(x.get("vnum")) == str(v.get("vnum")))
            out.append(point(s["lng"], s["lat"], name=v.get("volcano_name") or "Volcano",
                             alert=(v.get("alert_level") or "").lower(), color=(v.get("color_code") or "").lower(),
                             note=clip(s.get("synopsis"), 400), url=s.get("vUrl") or ""))
        except (requests.RequestException, StopIteration, KeyError, TypeError, ValueError) as e:
            print(f"  volcano {v.get('volcano_name')}: {e!r}")
            failed += 1
    if failed and not out:
        raise RuntimeError("no volcano notice could be read")
    return fc(out)


def fetch_disasters():
    """{county fips (or state + '000' for statewide): [recent federal declarations]}.
    FM rows are firefighting grants, not disaster or emergency declarations."""
    since = (utcnow() - datetime.timedelta(days=90)).strftime("%Y-%m-%d")
    rows = get_json("https://www.fema.gov/api/open/v2/DisasterDeclarationsSummaries", params={
        "$filter": f"declarationDate ge '{since}' and declarationType ne 'FM'", "$orderby": "declarationDate desc", "$top": "1000",
        "$select": "declarationDate,incidentType,declarationTitle,fipsStateCode,fipsCountyCode"})
    out = {}
    for r in rows["DisasterDeclarationsSummaries"]:
        fips = r["fipsStateCode"] + r["fipsCountyCode"]
        item = {"title": (r["declarationTitle"] or r["incidentType"] or "Disaster").title(),
                "date": r["declarationDate"][:10]}
        bucket = out.setdefault(FIPS_ALIAS.get(fips, fips), [])
        if item not in bucket:
            bucket.append(item)
    return out


# ─────────────────────────────────────────────
# EL NIÑO
# ─────────────────────────────────────────────
CPC = "https://www.cpc.ncep.noaa.gov"
SEASONS = ["DJF", "JFM", "FMA", "MAM", "AMJ", "MJJ", "JJA", "JAS", "ASO", "SON", "OND", "NDJ"]


def parse_roni(text):
    """{(year, season index): value} from CPC's 'SEAS YR ANOM' table."""
    out = {}
    for line in text.splitlines():
        p = line.split()
        if len(p) >= 3 and p[0] in SEASONS:
            out[(int(p[1]), SEASONS.index(p[0]))] = float(p[-1])
    return out


def event_series(roni, year):
    """13 overlapping seasons from May-Jul of `year` to May-Jul of the next; None = not yet known."""
    start = SEASONS.index("MJJ")
    return [roni.get((year + (start + i) // 12, (start + i) % 12)) for i in range(13)]


def parse_discussion(page):
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", page)
    text = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", text)))

    def find(pattern):
        m = re.search(pattern, text)
        return m.group(1).strip() if m else None
    return {"status": find(r"Alert System Status:\s*(.{3,60}?)\s*Synopsis"),
            "synopsis": find(r"Synopsis:\s*(.{20,600}?\.)\s"),
            "issued": find(r"(\d{1,2} (?:January|February|March|April|May|June|July|August|September|"
                           r"October|November|December) 20\d\d)")}


def fetch_enso():
    roni = parse_roni(get(f"{CPC}/data/indices/RONI.ascii.txt").text)
    if not roni:
        raise RuntimeError("CPC index file changed format")
    page = get(f"{CPC}/products/analysis_monitoring/enso_advisory/ensodisc.shtml")
    page.encoding = page.apparent_encoding
    latest = max(roni)
    # The running event starts in the May-Jul season of this year or, before summer, last year.
    this = latest[0] if latest[1] >= SEASONS.index("MJJ") else latest[0] - 1
    return {"discussion": parse_discussion(page.text),
            "latest": {"season": SEASONS[latest[1]], "year": latest[0], "value": roni[latest]},
            "this_year": this, "seasons": [SEASONS[(5 + i) % 12] for i in range(13)],
            "events": {str(y): event_series(roni, y) for y in (1982, 1997, 2015, this)}}


def fetch_rain_outlook():
    """CPC's official three-month rain outlook for the next season."""
    feats = get_features(f"{NOAA_MAPS}/vector/rest/services/outlooks/cpc_sea_precip_outlk/MapServer/0",
                         outFields="valid_seas,prob,cat", maxAllowableOffset="0.05", geometryPrecision="2")
    return fc([{"type": "Feature", "geometry": f["geometry"], "properties": {
        "season": f["properties"]["valid_seas"], "prob": f["properties"]["prob"], "cat": f["properties"]["cat"]}}
        for f in feats if f.get("geometry")])


# ─────────────────────────────────────────────
# BACKGROUND REFRESH
# ─────────────────────────────────────────────
# name: (fetch function, minutes between refreshes, label for the sources list)
FEEDS = {
    "alerts":     (fetch_alerts, 3, "Weather alerts, National Weather Service"),
    "quakes":     (fetch_quakes, 5, "Earthquakes, USGS"),
    "reports":    (fetch_reports, 10, "Storm reports, NWS via Iowa State"),
    "gauges":     (fetch_gauges, 15, "River levels, NOAA"),
    "hurricanes": (fetch_hurricanes, 15, "Hurricanes, National Hurricane Center"),
    "wildfires":  (fetch_wildfires, 15, "Wildfires, National Interagency Fire Center"),
    "heat":       (fetch_heat, 30, "Satellite heat spots, NASA"),
    "smoke":      (fetch_smoke, 60, "Smoke, NOAA"),
    "air":        (fetch_air, 30, "Air quality, EPA AirNow"),
    "outlook":    (fetch_outlook, 30, "Thunderstorm outlook, Storm Prediction Center"),
    "shelters":   (fetch_shelters, 30, "Open shelters, FEMA"),
    "volcanoes":  (fetch_volcanoes, 60, "Volcanoes, USGS"),
    "disasters":  (fetch_disasters, 360, "Disaster declarations, FEMA"),
    "drought":    (fetch_drought, 720, "Drought, US Drought Monitor"),
    "enso":       (fetch_enso, 360, "El Niño, Climate Prediction Center"),
    "rain_outlook": (fetch_rain_outlook, 720, "Seasonal rain outlook, Climate Prediction Center"),
}
GEOJSON_FEEDS = [f for f in FEEDS if f not in ("disasters", "enso")]
_next_run = {}
_failing = {}       # feed -> failed refreshes in a row


def refresh(name):
    fetch, minutes, _ = FEEDS[name]
    try:
        put(name, fetch())
        _failing.pop(name, None)
        _next_run[name] = time.time() + (30 if name in _retry_soon else minutes * 60)
        _retry_soon.discard(name)
    except Exception as e:                      # one broken feed must never stop the others
        print(f"  {name} refresh failed: {redact(e)}")
        _failing[name] = _failing.get(name, 0) + 1
        with store_lock:
            if name in store:
                store[name]["ok"] = False       # keep serving the last good data, marked as old
        _next_run[name] = time.time() + min(minutes, 2 * _failing[name]) * 60      # back off if it stays down


def save_cache():
    with store_lock:
        snapshot = {n: {"data": e["data"], "updated": e["updated"]} for n, e in store.items()}
    try:
        with open(CACHE_FILE + ".tmp", "w") as out:
            json.dump(snapshot, out)
        os.replace(CACHE_FILE + ".tmp", CACHE_FILE)
    except OSError as e:
        print(f"  cache not saved: {e}")


def load_cache():
    """Lets a restart show recent data at once. Timestamps come along, so old data still looks old."""
    try:
        if time.time() - os.path.getmtime(CACHE_FILE) < 3600:
            with open(CACHE_FILE) as saved:
                for name, entry in json.load(saved).items():
                    put(name, entry["data"], entry["updated"])
            for f in (data_of("alerts") or fc([]))["features"]:
                if f["properties"].get("exact"):
                    _shapes[f["properties"]["id"]] = f["geometry"]["coordinates"]
    except (OSError, ValueError, KeyError) as e:
        print(f"  no usable cache: {e!r}")


def background_loop():
    load_cache()
    with ThreadPoolExecutor(max_workers=6) as pool:
        while True:
            due = [n for n in FEEDS if time.time() >= _next_run.get(n, 0)]
            if due:
                list(pool.map(refresh, due))
                save_cache()
            time.sleep(10)


# ─────────────────────────────────────────────
# OWNER EMAIL (optional) — only to ALERT_EMAIL, one digest per refresh
# ─────────────────────────────────────────────
EMAIL_EVENTS = {"Tornado Warning", "Hurricane Warning", "Tsunami Warning", "Extreme Wind Warning",
                "Storm Surge Warning"}
_emailed = None     # None until the first refresh, which only records what's already active


def email_new_alerts(alerts):
    global _emailed
    if not (SENDGRID_API_KEY and ALERT_EMAIL):
        return
    # An update to a warning gets a new id but keeps its VTEC event number, e.g. KPQR.TO.W.0007.
    hits = {re.sub(r"^/O\.\w+\.|\.\d{6}T.*$", "", a["vtec"]) or a["id"]: a
            for a in alerts if a["event"] in EMAIL_EVENTS}
    new = [] if _emailed is None else [a for key, a in hits.items() if key not in _emailed]
    _emailed = (_emailed or set()) | set(hits)
    if not new:
        return
    body = "\n\n".join(f"{a['event']}: {a['area']}\n{a['what']}" for a in new[:20])
    if len(new) > 20:
        body += f"\n\n...and {len(new) - 20} more."
    try:
        requests.post("https://api.sendgrid.com/v3/mail/send", timeout=20,
                      headers={"Authorization": f"Bearer {SENDGRID_API_KEY}"},
                      json={"personalizations": [{"to": [{"email": ALERT_EMAIL}]}], "from": {"email": ALERT_EMAIL},
                            "subject": f"Hazard Monitor: {len(new)} new severe warning(s)",
                            "content": [{"type": "text/plain", "value": body}]}).raise_for_status()
    except requests.RequestException as e:
        print(f"  alert email failed: {redact(e)}")


# ─────────────────────────────────────────────
# PLACE LOOKUP
# ─────────────────────────────────────────────
_memo, _memo_lock = {}, threading.Lock()


def remember(key, seconds, make):
    """Tiny time-limited cache so repeat searches don't hammer weather.gov or Groq."""
    with _memo_lock:
        hit = _memo.get(key)
        if hit and hit[0] > time.time():
            return hit[1]
    value = make()
    if value is not None:
        with _memo_lock:
            if len(_memo) > 500:
                _memo.clear()
            _memo[key] = (time.time() + seconds, value)
    return value


def shape_forecast(periods):
    """Fold the NWS day/night periods into up to 3 days."""
    days = {}
    for p in periods:
        d = days.setdefault(p["startTime"][:10], {"date": p["startTime"][:10]})
        if p["isDaytime"]:
            d.update(high=p["temperature"], text=p["shortForecast"], wind=p["windSpeed"],
                     rain=(p.get("probabilityOfPrecipitation") or {}).get("value"))
        else:
            d["low"] = p["temperature"]
            d.setdefault("text", p["shortForecast"])
            d.setdefault("wind", p["windSpeed"])
            d.setdefault("rain", (p.get("probabilityOfPrecipitation") or {}).get("value"))
    return list(days.values())[:3]


def place_weather(lat, lng):
    """County, time zone and forecast for a point. {"covered": False} when NWS doesn't cover it."""
    try:
        pt = get_json(f"{NWS_API}/points/{lat},{lng}", timeout=12)["properties"]
    except requests.HTTPError as e:
        if e.response is not None and e.response.status_code == 404:
            return {"covered": False}
        raise
    zone = (pt.get("county") or "").rsplit("/", 1)[-1]          # e.g. WAC063
    fips = STATE_FIPS.get(zone[:2], "") + zone[3:] if zone[2:3] == "C" else None
    near = ((pt.get("relativeLocation") or {}).get("properties")) or {}
    out = {"covered": True, "tz": pt.get("timeZone"), "fips": FIPS_ALIAS.get(fips, fips),
           "near": ", ".join(filter(None, (near.get("city"), near.get("state")))), "forecast": None}
    try:
        out["forecast"] = shape_forecast(get_json(pt["forecast"], timeout=12)["properties"]["periods"])
    except (requests.RequestException, KeyError, TypeError) as e:
        print(f"  forecast unavailable: {e!r}")
    return out


def point_alerts(lat, lng):
    """Alerts for an exact point, straight from NWS so they're current to the minute."""
    return slim_alerts(get_json(f"{NWS_API}/alerts/active", timeout=12, params={"point": f"{lat},{lng}"})["features"])


def county_alerts(fips):
    if (age_minutes("alert_list") or 999) > 15:     # too old to call current
        raise RuntimeError("alert list is missing or stale")
    return [a for a in data_of("alert_list") if fips in a["fips"]]


def attempt(fn, *args):
    try:
        return fn(*args)
    except Exception as e:
        print(f"  {fn.__name__}{args} failed: {redact(e)}")
        return None


def look_up(lat, lng, fips=None):
    key = ("place", fips or (lat, lng))

    def build():
        with ThreadPoolExecutor(max_workers=2) as pool:
            weather_job = pool.submit(attempt, place_weather, lat, lng)
            alerts = attempt(county_alerts, fips) if fips else attempt(point_alerts, lat, lng)
            weather = weather_job.result()
        weather = weather or {}
        code = fips or weather.get("fips")
        out = {"lat": lat, "lng": lng, "whole_county": bool(fips), "ai": bool(GROQ_API_KEY and alerts), "alerts": alerts,    # None = couldn't check
               "covered": weather.get("covered", True), 
               "checked": store["alert_list"]["updated"] if fips and alerts is not None else iso(utcnow()), "tz": weather.get("tz"),
               "near": weather.get("near"), "forecast": weather.get("forecast"), "county": None}
        if code in COUNTIES:
            p = COUNTIES[code]["properties"]
            declared = data_of("disasters") or {}
            both = declared.get(code, []) + declared.get(code[:2] + "000", [])      # county + statewide
            out["county"] = {"fips": code, "name": county_title(code), "past": p, "risk": county_risk(code),
                             "disasters": [d for i, d in enumerate(both) if d not in both[:i]]}
        return out

    result = remember(key, 120, build)
    if result["alerts"] is None or (result["covered"] and not result["forecast"]):
        with _memo_lock:
            _memo.pop(key, None)                    # don't cache a failure
    return result


RISKS = {"to": "Tornado", "wf": "Wildfire", "eq": "Earthquake", "fl": "River flooding", "cf": "Coastal flooding",
         "hu": "Hurricane", "ha": "Hail", "lt": "Lightning", "hw": "Heat", "is": "Ice storm", "sw": "Strong wind",
         "ww": "Winter weather"}


def county_risk(fips):
    """FEMA National Risk Index: long-term baseline, not today's weather."""
    n = NRI.get(fips) or NRI.get(FIPS_UNALIAS.get(fips))
    if not n:
        return None
    losses = sorted(((n.get(k) or 0, label) for k, label in RISKS.items()), reverse=True)
    return {"rating": n.get("rr"), "total": n.get("ev"),
            "top": [{"name": label, "loss": v} for v, label in losses[:4] if v > 0]}


# ─────────────────────────────────────────────
# AI SUMMARY (optional) — only ever rewrites official alerts
# ─────────────────────────────────────────────
_ai_calls = []


def ask_ai(prompt):
    """Text from Groq, or None. Never raises and never returns error text as if it were a summary."""
    if not GROQ_API_KEY:
        return None
    now = time.time()
    _ai_calls[:] = [t for t in _ai_calls if now - t < 600]
    if len(_ai_calls) >= 30:            # at most 30 new summaries per 10 minutes, site-wide
        print("  AI: over budget, skipping")
        return None
    _ai_calls.append(now)
    for model in GROQ_MODELS:
        try:
            r = requests.post("https://api.groq.com/openai/v1/chat/completions", timeout=40,
                              headers={"Authorization": f"Bearer {GROQ_API_KEY}"}, json={
                                  "model": model, "temperature": 0.2,
                                  # These models think first and that counts against the limit.
                                  "max_completion_tokens": 1500, "reasoning_effort": "low",
                                  "messages": [{"role": "system", "content": (
                                      "You turn official US hazard alerts into plain English for the public. Use only "
                                      "facts in the data you are given. Never add places, numbers, hazards or advice "
                                      "that are not there. No markdown, no headings, no greetings.")},
                                      {"role": "user", "content": prompt}]})
            r.raise_for_status()
            text = (r.json()["choices"][0]["message"]["content"] or "").strip()
            if text:
                return text
        except (requests.RequestException, KeyError, IndexError, ValueError) as e:
            print(f"  AI {model}: {redact(e)}")
    return None


def national_prompt():
    n = data_of("national")
    if not n or (age_minutes("alert_list") or 999) > 15:
        return None
    events = "\n".join(f"- {e['event']}: {e['count']} in {', '.join(e['states'][:12])}" for e in n["events"][:15])
    worst = "\n".join(f"- {a['event']} for {a['area'][:150]}: {a['what'][:250]}"
                      for a in [a for a in data_of("alert_list") if not a["marine"]][:8])
    return ("Summarize today's US weather hazards in 3 to 4 short sentences, most dangerous first. "
            "Say which states are affected.\n\nAlerts on land by type:\n" + events + "\n\nMost serious:\n" + worst)


def place_prompt(info):
    if not info["alerts"]:
        return None
    name = info["county"]["name"] if info["whole_county"] and info["county"] else info["near"]
    body = "\n\n".join(f"{a['event']}\nArea: {a['area'][:300]}\n{a['text'][:1200]}\nInstructions: {a['todo'][:400]}"
                       for a in info["alerts"][:4])
    return (f"Summarize these alerts for someone in {name or 'this area'} in 2 to 4 short sentences: what, when, "
            f"and the most useful thing to do.\n\n{body}")


# ─────────────────────────────────────────────
# ROUTES
# ─────────────────────────────────────────────
def cached(body, updated, ok=True, seconds=60):
    resp = Response(body, mimetype="application/json")
    resp.headers["Cache-Control"] = f"public, max-age={seconds}"
    resp.headers["X-Data-Updated"] = updated
    resp.headers["X-Data-Ok"] = "1" if ok else "0"
    resp.set_etag(hashlib.md5(body + updated.encode()).hexdigest())
    return resp.make_conditional(request)       # also matches the W/ tags Render's proxy rewrites


def location_args():
    """(lat, lng, fips) from ?lat=&lng= or ?county=king-county-wa, or a 400."""
    slug = request.args.get("county")
    if slug:
        fips = COUNTY_SLUGS.get(slug)
        if not fips:
            abort(400)
        lng, lat = county_center(fips)
        return round(lat, 4), round(lng, 4), fips
    lat, lng = request.args.get("lat", type=float), request.args.get("lng", type=float)
    if lat is None or lng is None or not (-90 <= lat <= 90 and -180 <= lng <= 180):
        abort(400)
    return round(lat, 4), round(lng, 4), None


@app.route("/api/feed/<name>")
def api_feed(name):
    if name not in GEOJSON_FEEDS and name not in ("national", "enso"):
        abort(404)
    entry = store.get(name)
    source = "alerts" if name == "national" else name
    if not entry:       # 503: still starting, ask again. 502: tried and failed, so say so now.
        return jsonify(error="unavailable"), 502 if source in _failing else 503, {"Cache-Control": "no-store"}
    return cached(entry["body"], entry["updated"], store.get(source, entry)["ok"])


@app.route("/api/place")
def api_place():
    resp = jsonify(look_up(*location_args()))
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.route("/api/summary")
def api_summary():
    """AI summary of the national picture, or of one place."""
    if request.args:
        args = location_args()
        prompt = place_prompt(look_up(*args))
        key, keep = ("ai", args), 600
    else:
        prompt, key, keep = national_prompt(), ("ai", "us"), 1800
    text = remember(key, keep, lambda: ask_ai(prompt)) if prompt else None
    return (jsonify(text=text), 200 if text else 503, {"Cache-Control": "no-store"})


@app.route("/api/status")
def api_status():
    return jsonify([{"name": n, "label": label, "updated": (store.get(n) or {}).get("updated"),
                     "ok": bool(store.get(n)) and store[n]["ok"]} for n, (_, _, label) in FEEDS.items()])


@app.route("/healthz")
def healthz():
    """Always 200 so a slow first load can't fail a deploy; "ok" says whether alerts are current."""
    age = age_minutes("alert_list")
    return jsonify(ok=age is not None and age <= 15, alerts_age_minutes=age)


def page(template, **kw):
    resp = Response(render_template(template, token=MAPBOX_TOKEN, ai=bool(GROQ_API_KEY), v=ASSET_VERSION, **kw))
    resp.headers["Cache-Control"] = "no-cache"
    return resp


def _asset_version():
    h = hashlib.md5()
    for name in sorted(os.listdir(os.path.join(HERE, "static"))):
        if name.endswith((".js", ".css", ".geojson")):
            with open(os.path.join(HERE, "static", name), "rb") as asset:
                h.update(asset.read())
    return h.hexdigest()[:8]


ASSET_VERSION = _asset_version()
SLUG = re.compile(r"^[a-z0-9-]{2,60}-([a-z]{2})$")


@app.route("/")
def home():
    return page("index.html", place=None)


@app.route("/<slug>")
def place_page(slug):
    """Shareable links such as /spokane-wa or /king-county-wa."""
    m = SLUG.match(slug)
    if not m or m.group(1).upper() not in STATE_FIPS:
        abort(404)
    fips = COUNTY_SLUGS.get(slug)
    name = county_title(fips) if fips else slug[:-3].replace("-", " ").title() + ", " + m.group(1).upper()
    return page("index.html", place={"name": name, "slug": slug, "county": bool(fips)})


@app.route("/el-nino")
def el_nino():
    return page("el-nino.html")


@app.route("/mapbox")
def old_map():
    return redirect("/", 301)


@app.route("/analytics/")
def old_analytics():
    return redirect("/el-nino", 301)


@app.errorhandler(404)
def not_found(_):
    if request.path.startswith("/api/"):
        return jsonify(error="not found"), 404
    return page("404.html"), 404


@app.after_request
def security_headers(resp):
    resp.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' https://api.mapbox.com; worker-src blob:; child-src blob:; "
        "style-src 'self' 'unsafe-inline' https://api.mapbox.com https://fonts.googleapis.com; "
        "font-src https://fonts.gstatic.com; img-src 'self' data: blob: https://*.mapbox.com; "
        "connect-src 'self' https://*.mapbox.com https://mesonet.agron.iastate.edu; "
        "frame-ancestors 'self'; base-uri 'self'; form-action 'self'")
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    resp.headers["Permissions-Policy"] = "geolocation=(self), microphone=(), camera=()"
    return resp


# ─────────────────────────────────────────────
# START — the refresh loop begins on the first request. Tests set NO_BACKGROUND=1.
# ─────────────────────────────────────────────
for _name, _what in (("MAPBOX_TOKEN", "the map won't load"), ("FIRMS_KEY", "no satellite heat spots"),
                     ("AIRNOW_KEY", "no air quality layer"), ("GROQ_API_KEY", "no AI summaries")):
    if not _env(_name):
        print(f"  {_name} is not set: {_what}")

_loop_pid, _loop_lock = None, threading.Lock()


@app.before_request
def start_background():
    """Start refreshing in the process that serves requests, on its first request.
    Starting at import broke under gunicorn --preload: the thread stayed in the parent,
    and the forked worker served an empty store forever."""
    global _loop_pid
    if _loop_pid != os.getpid() and not _env("NO_BACKGROUND"):
        with _loop_lock:
            if _loop_pid != os.getpid():
                _loop_pid = os.getpid()
                threading.Thread(target=background_loop, daemon=True).start()

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(_env("PORT", "8050")))
