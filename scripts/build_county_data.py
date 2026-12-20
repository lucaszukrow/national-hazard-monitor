"""Build static/counties.geojson: county shapes + population + past El Niño winters.

Run by hand (about once a year, or when NCEI republishes climdiv):
    python3 scripts/build_county_data.py

For each county it records how Dec-Feb rain and temperature compared with the
1991-2020 normal during the three strongest modern El Niño winters, and how that
winter ranks against every winter since 1895-96.
"""
import csv, io, json, os, re
import requests

COUNTIES = "https://raw.githubusercontent.com/plotly/datasets/master/geojson-counties-fips.json"
CENSUS = ("https://www2.census.gov/programs-surveys/popest/datasets/2020-2023/"
          "counties/totals/co-est2023-alldata.csv")
CLIMDIV = "https://www.ncei.noaa.gov/pub/data/cirs/climdiv/"
WINTERS = {"1982": 1983, "1997": 1998, "2015": 2016}   # label (December's year) -> Jan/Feb year
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "static", "counties.geojson")

STATES = ("01AL 02AK 04AZ 05AR 06CA 08CO 09CT 10DE 11DC 12FL 13GA 15HI 16ID 17IL 18IN 19IA "
          "20KS 21KY 22LA 23ME 24MD 25MA 26MI 27MN 28MS 29MO 30MT 31NE 32NV 33NH 34NJ 35NM "
          "36NY 37NC 38ND 39OH 40OK 41OR 42PA 44RI 45SC 46SD 47TN 48TX 49UT 50VT 51VA 53WA "
          "54WV 55WI 56WY 72PR").split()
FIPS_TO_ABBR = {s[:2]: s[2:] for s in STATES}
# climdiv numbers the lower 48 alphabetically by state name (01-48); Alaska is 50.
LOWER48 = [s[:2] for s in STATES if s[2:] not in ("AK", "DC", "HI", "PR")]
CLIM_TO_FIPS = {f"{i + 1:02d}": f for i, f in enumerate(LOWER48)}
CLIM_TO_FIPS["50"] = "02"

# The shapes use pre-2022 county codes; the Census file uses current ones.
RENAMED = {"46113": ["46102"], "02270": ["02158"], "02261": ["02063", "02066"]}
NEW_NAMES = {"46113": "Oglala Lakota", "02270": "Kusilvak"}
# Connecticut's counties were replaced by planning regions, so use the 2020 census count.
CT_POP = {"09001": 957419, "09003": 899498, "09005": 185186, "09007": 164245,
          "09009": 864835, "09011": 268555, "09013": 149788, "09015": 116418}


def get(url):
    r = requests.get(url, timeout=120)
    r.raise_for_status()
    return r


def climdiv(kind):
    """{fips: {year: [12 monthly values]}} for 'pcpn' or 'tmpc'."""
    name = sorted(re.findall(rf"climdiv-{kind}cy-v[\d.]+-\d+", get(CLIMDIV).text))[-1]
    print("  using", name)
    out = {}
    for line in get(CLIMDIV + name).text.splitlines():
        parts = line.split()
        code = parts[0]
        state = CLIM_TO_FIPS.get(code[:2])
        if code[:5] == "18511":         # NOAA files Washington, DC under Maryland
            out.setdefault("11001", {})[int(code[7:11])] = [float(v) for v in parts[1:13]]
        elif state:
            out.setdefault(state + code[2:5], {})[int(code[7:11])] = [float(v) for v in parts[1:13]]
    return out


def winters(years, combine, missing):
    """{Jan/Feb year: Dec-Feb value}, skipping winters with missing months."""
    out = {}
    for y in years:
        if y - 1 in years:
            vals = [years[y - 1][11], years[y][0], years[y][1]]
            if all(v > missing for v in vals):
                out[y] = combine(vals)
    return out


def main():
    print("shapes");  shapes = get(COUNTIES).json()["features"]
    print("census")
    pop = {r["STATE"].zfill(2) + r["COUNTY"].zfill(3): int(r["POPESTIMATE2023"])
           for r in csv.DictReader(io.StringIO(get(CENSUS).content.decode("latin-1")))
           if r["COUNTY"] not in ("0", "000")}
    print("climate"); rain, temp = climdiv("pcpn"), climdiv("tmpc")

    feats = []
    for f in shapes:
        fips = f["id"]
        props = {"f": fips, "n": NEW_NAMES.get(fips, f["properties"]["NAME"]), "s": FIPS_TO_ABBR.get(fips[:2], ""),
                 "k": f["properties"].get("LSAD", ""),
                 "p": CT_POP.get(fips) or sum(pop.get(c, 0) for c in RENAMED.get(fips, [fips]))}
        for key, table, combine, missing in (("r", rain, sum, -9), ("t", temp, lambda v: sum(v) / 3, -99)):
            codes = RENAMED.get(fips, [fips])           # a county since split in two has no single record
            w = winters(table.get(fips) or (table.get(codes[0]) if len(codes) == 1 else None) or {}, combine, missing)
            base = [w[y] for y in range(1991, 2021) if y in w]
            if len(base) < 25 or any(y not in w for y in WINTERS.values()):
                continue
            normal = sum(base) / len(base)
            ranked = sorted(w.values(), reverse=True)   # rank 1 = wettest / warmest
            for label, y in WINTERS.items():
                value = round(100 * w[y] / normal) if key == "r" else round(w[y] - normal, 1)
                props[key + label] = value
                props[key + label + "k"] = ranked.index(w[y]) + 1
            props[key + "n"] = len(w)
            avg = [props[key + l] for l in WINTERS]
            props[key + "avg"] = round(sum(avg) / 3) if key == "r" else round(sum(avg) / 3, 1)

        def thin(c):
            return [round(c[0], 3), round(c[1], 3)] if isinstance(c[0], (int, float)) else [thin(x) for x in c]
        feats.append({"type": "Feature", "id": int(fips), "properties": props,
                      "geometry": {"type": f["geometry"]["type"], "coordinates": thin(f["geometry"]["coordinates"])}})

    with open(OUT, "w") as fh:
        json.dump({"type": "FeatureCollection", "features": feats}, fh, separators=(",", ":"))
    print(len(feats), "counties,", os.path.getsize(OUT) // 1024, "KB,",
          sum("ravg" in f["properties"] for f in feats), "with rain history,",
          sum(not f["properties"]["p"] for f in feats), "without population")


if __name__ == "__main__":
    main()
