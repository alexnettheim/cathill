#!/usr/bin/env python3
"""Fetch Overture Maps features for a bbox and write an Overpass-format JSON for build-route.js.

Dependencies (pip install): pyarrow requests shapely

Only the bytes that are needed are downloaded: each GeoParquet file's footer is read once (HTTP
range request) to build a small row-group bbox index, cached under scripts/.cache/overture/; then
only the row groups whose bbox statistics intersect the requested bbox are read, and only the
columns that are used. Rows are then filtered with the per-row `bbox` struct column.

Usage:
  python3 scripts/fetch-overture.py --route=scripts/routes/alpe-dhuez.json \
      --out=scripts/.cache/overture-alpe-dhuez.json
  python3 scripts/fetch-overture.py --near=W,S,E,N --far=W,S,E,N --out=features.json

  --route=<json>       get near/far bboxes from `node scripts/build-route.js <json> --print-bbox`
  --near / --far       lon/lat bboxes: near = buildings, roads; far = land cover/use, water, places
  --release=<id>       Overture release (default 2026-11-18.0)
  --min-building-area  drop footprints smaller than this many m² (default 0)
  --simplify=<m>       simplify land cover / land use / water polygons (metres, default 2)
  --workers=<n>        parallel HTTP requests (default 24)
  --shrub-as=<tag>     natural=* value for land cover "shrub" (default scrub; in the Alps Overture
                       labels most alpine meadow as shrub and has almost no "grass", so
                       --shrub-as=grassland may look more realistic)

Output: {"version":0.6, "generator":"overture", "elements":[...]} with ways (closed rings for
areas), multipolygon relations (outer/inner member ways) and nodes, tagged like OpenStreetMap.
Data: Overture Maps Foundation (ODbL for OSM-derived layers, CDLA-Permissive-2.0 for others).
"""
import argparse
import io
import json
import math
import os
import re
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import requests
import shapely
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, box
from shapely.ops import substring

BUCKET = "https://s3.us-west-2.amazonaws.com/overturemaps-us-west-2/"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, "scripts", ".cache", "overture")
WORKERS = 24


def log(*a):
    print("[overture]", *a, file=sys.stderr, flush=True)


# ───────────── HTTP range access ─────────────
_tls = threading.local()


def session():
    if not hasattr(_tls, "s"):
        _tls.s = requests.Session()
    return _tls.s


def get(url, rng=None, params=None):
    for attempt in range(5):
        try:
            r = session().get(url, params=params, headers={"Range": rng} if rng else {}, timeout=120)
            if r.status_code in (200, 206):
                return r
            if r.status_code in (403, 404):
                r.raise_for_status()
        except requests.HTTPError:
            raise
        except requests.RequestException as e:
            if attempt == 4:
                raise
            log(f"retry {url[-40:]} ({e.__class__.__name__})")
        time.sleep(1 + attempt * 2)
    raise RuntimeError(f"GET failed: {url}")


class RangeFile(io.RawIOBase):
    """Seekable read-only file over HTTP range requests; the footer bytes can be pre-seeded."""

    def __init__(self, url, size, tail=b""):
        self.url, self.size, self.pos, self.tail = url, size, 0, tail
        self.fetched = 0

    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos

    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos

    def readinto(self, b):
        n = min(len(b), self.size - self.pos)
        if n <= 0:
            return 0
        t0 = self.size - len(self.tail)
        if self.tail and self.pos >= t0:
            data = self.tail[self.pos - t0:self.pos - t0 + n]
        else:
            data = get(self.url, f"bytes={self.pos}-{self.pos + n - 1}").content
            self.fetched += len(data)
        b[:len(data)] = data
        self.pos += len(data)
        return len(data)


def footer(url, size):
    r = get(url, "bytes=-65536")
    tail = r.content
    n = struct.unpack("<I", tail[-8:-4])[0]
    if n + 8 > len(tail):
        tail = get(url, f"bytes={size - n - 8}-{size - 1}").content
    return tail


def list_keys(prefix):
    keys, token = [], None
    while True:
        p = {"list-type": "2", "prefix": prefix}
        if token:
            p["continuation-token"] = token
        x = get(BUCKET, params=p).text
        keys += [(k, int(s)) for k, s in re.findall(r"<Key>([^<]+)</Key>.*?<Size>(\d+)</Size>", x)
                 if k.endswith(".parquet")]
        m = re.search(r"<NextContinuationToken>([^<]+)<", x)
        if not m:
            return keys
        token = m.group(1)


def file_index(release, theme, typ):
    """[{key, size, rgs: [[xmin, xmax, ymin, ymax], ...]}] from row-group bbox statistics (cached)."""
    path = os.path.join(CACHE, release, f"{theme}-{typ}.json")
    if os.path.exists(path):
        return json.load(open(path))
    keys = list_keys(f"release/{release}/theme={theme}/type={typ}/")
    log(f"indexing {theme}/{typ}: reading {len(keys)} parquet footers")

    def one(ks):
        key, size = ks
        url = BUCKET + key
        md = pq.ParquetFile(RangeFile(url, size, footer(url, size))).metadata
        cols = {md.schema.column(i).path: i for i in range(md.num_columns)}
        ix = [cols[f"bbox.{c}"] for c in ("xmin", "xmax", "ymin", "ymax")]
        rgs = []
        for g in range(md.num_row_groups):
            rg = md.row_group(g)
            st = [rg.column(i).statistics for i in ix]
            if any(s is None or not s.has_min_max for s in st):
                rgs.append([-180, 180, -90, 90])
            else:
                rgs.append([st[0].min, st[1].max, st[2].min, st[3].max])
        return {"key": key, "size": size, "rgs": rgs}

    with ThreadPoolExecutor(WORKERS) as ex:
        out = list(ex.map(one, keys))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(out, open(path, "w"))
    return out


def hits(b, bbox):
    W, S, E, N = bbox
    return b[0] <= E and b[1] >= W and b[2] <= N and b[3] >= S


def read(release, theme, typ, bbox, columns, row_filter=None):
    """Rows (dicts, with shapely `geom`) of theme/type whose bbox intersects `bbox`."""
    idx = file_index(release, theme, typ)
    jobs = [(f, [g for g, b in enumerate(f["rgs"]) if hits(b, bbox)]) for f in idx]
    jobs = [j for j in jobs if j[1]]
    W, S, E, N = bbox
    stats = {"bytes": 0, "rgs": sum(len(r) for _, r in jobs)}

    def one(job):
        f, rgs = job
        url = BUCKET + f["key"]
        rf = RangeFile(url, f["size"], footer(url, f["size"]))
        pf = pq.ParquetFile(rf, pre_buffer=True)
        cols = [c for c in columns + ["geometry", "bbox"] if c in pf.schema_arrow.names]
        out = []
        for g in rgs:  # one row group at a time keeps memory bounded
            t = pf.read_row_group(g, columns=cols)
            bb = t.column("bbox")
            m = pc.and_(pc.and_(pc.less_equal(pc.struct_field(bb, "xmin"), E), pc.greater_equal(pc.struct_field(bb, "xmax"), W)),
                        pc.and_(pc.less_equal(pc.struct_field(bb, "ymin"), N), pc.greater_equal(pc.struct_field(bb, "ymax"), S)))
            t = t.filter(pc.fill_null(m, False))
            if not t.num_rows:
                continue
            geoms = shapely.from_wkb(t.column("geometry").to_numpy(zero_copy_only=False))
            for row, gm in zip(t.drop_columns(["geometry"]).to_pylist(), geoms):
                row["geom"] = gm
                if row_filter is None or row_filter(row):
                    out.append(row)
        stats["bytes"] += rf.fetched
        return out

    with ThreadPoolExecutor(min(WORKERS, max(1, len(jobs)))) as ex:
        rows = [r for part in ex.map(one, jobs) for r in part]
    log(f"{theme}/{typ}: {len(rows)} features from {stats['rgs']} row groups in {len(jobs)} files "
        f"({stats['bytes'] / 1048576:.1f} MB of column data)")
    return rows


# ───────────── Overpass-format output ─────────────
class Out:
    def __init__(self):
        self.elements, self.nid = [], 0

    def _id(self):
        self.nid += 1
        return self.nid

    @staticmethod
    def coords(seq):
        return [{"lat": round(y, 7), "lon": round(x, 7)} for x, y in seq]

    def way(self, coords, tags):
        g = self.coords(coords)
        if len(g) >= 2:
            self.elements.append({"type": "way", "id": self._id(), "tags": tags, "geometry": g})

    def ring(self, ring):
        g = self.coords(ring.coords)
        if g and g[0] != g[-1]:
            g.append(dict(g[0]))
        return g if len(g) >= 4 else None

    def polygon(self, geom, tags, split_multi=False):
        """Polygon → closed way; holes or several parts → multipolygon relation."""
        polys = [p for p in getattr(geom, "geoms", [geom]) if isinstance(p, Polygon) and not p.is_empty]
        if not polys:
            return 0
        if split_multi and len(polys) > 1:
            return sum(self.polygon(p, tags) for p in polys)
        if len(polys) == 1 and not polys[0].interiors:
            g = self.ring(polys[0].exterior)
            if g:
                self.elements.append({"type": "way", "id": self._id(), "tags": tags, "geometry": g})
                return 1
            return 0
        members = []
        for p in polys:
            g = self.ring(p.exterior)
            if not g:
                continue
            members.append({"type": "way", "ref": self._id(), "role": "outer", "geometry": g})
            for h in p.interiors:
                g = self.ring(h)
                if g:
                    members.append({"type": "way", "ref": self._id(), "role": "inner", "geometry": g})
        if not members:
            return 0
        self.elements.append({"type": "relation", "id": self._id(), "tags": {"type": "multipolygon", **tags}, "members": members})
        return 1

    def node(self, x, y, tags):
        self.elements.append({"type": "node", "id": self._id(), "lat": round(y, 7), "lon": round(x, 7), "tags": tags})


def name_of(row):
    n = row.get("names")
    return (n or {}).get("primary")


def area_m2(geom, lat):
    k = 111320.0
    return geom.area * k * k * math.cos(math.radians(lat))


def polys_only(g):
    if g is None or g.is_empty:
        return None
    if isinstance(g, (Polygon, MultiPolygon)):
        return g
    parts = [p for p in getattr(g, "geoms", []) if isinstance(p, (Polygon, MultiPolygon))]
    flat = [q for p in parts for q in getattr(p, "geoms", [p])]
    return MultiPolygon(flat) if flat else None


def lines_only(g):
    if g is None or g.is_empty:
        return []
    if isinstance(g, LineString):
        return [g]
    return [q for p in getattr(g, "geoms", []) for q in lines_only(p)]


LAND_COVER = {
    "forest": {"natural": "wood"}, "mangrove": {"natural": "wood"},
    "grass": {"natural": "grassland"}, "moss": {"natural": "grassland"},
    "wetland": {"natural": "wetland", "wetland": "marsh"},  # classify() has no wetland: reads as grass
    "shrub": {"natural": "scrub"}, "barren": {"natural": "bare_rock"}, "rock": {"natural": "bare_rock"},
    "snow": {"natural": "glacier"}, "crop": {"landuse": "farmland"}, "urban": {"landuse": "residential"},
}
LEISURE = {"park", "pitch", "golf_course", "playground", "stadium", "track", "garden", "dog_park",
           "sports_centre", "nature_reserve", "marina", "water_park", "camp_site"}
NATURAL_LU = {"wood", "scrub", "heath", "grassland", "wetland", "bare_rock", "scree", "glacier", "sand", "beach", "shingle"}
ROAD = {"motorway", "trunk", "primary", "secondary", "tertiary", "residential", "living_street", "unclassified",
        "service", "pedestrian", "footway", "steps", "path", "track", "cycleway", "bridleway"}


def main():
    global WORKERS
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--route")
    ap.add_argument("--near")
    ap.add_argument("--far")
    ap.add_argument("--out", required=True)
    ap.add_argument("--release", default="2026-11-18.0")
    ap.add_argument("--min-building-area", type=float, default=0)
    ap.add_argument("--simplify", type=float, default=2.0)
    ap.add_argument("--workers", type=int, default=WORKERS)
    ap.add_argument("--shrub-as", default="scrub")
    a = ap.parse_args()
    WORKERS = a.workers
    if a.route:
        env = dict(os.environ, NODE_USE_ENV_PROXY="1")
        res = subprocess.run(["node", os.path.join(ROOT, "scripts", "build-route.js"), a.route, "--print-bbox"],
                             capture_output=True, text=True, env=env, check=True)
        bb = json.loads(res.stdout.strip().splitlines()[-1])
        near, far = bb["near"], bb["far"]
    else:
        if not (a.near and a.far):
            ap.error("give --route or both --near and --far")
        near, far = [list(map(float, s.split(","))) for s in (a.near, a.far)]
    log(f"near {near}\n[overture] far  {far}")
    rel = a.release
    out = Out()
    LAND_COVER["shrub"] = {"natural": a.shrub_as}
    lat0 = (near[1] + near[3]) / 2
    tol = a.simplify / 111320.0
    far_box = box(*far).buffer(0.002, join_style=2)
    counts = {}

    def area_feature(geom, tags, kind):
        g = polys_only(geom.intersection(far_box) if not far_box.contains(geom) else geom)
        if g is None:
            return
        if tol > 0:
            g = polys_only(g.simplify(tol, preserve_topology=True))
        if g is not None and out.polygon(g, tags):
            counts[kind] = counts.get(kind, 0) + 1

    # 1. land cover (ESA WorldCover-derived). Several zoom-level generalisations exist; keep the most detailed.
    rows = read(rel, "base", "land_cover", far, ["subtype", "cartography"])
    if rows:
        best = max((r.get("cartography") or {}).get("max_zoom") or 99 for r in rows)
        rows = [r for r in rows if ((r.get("cartography") or {}).get("max_zoom") or 99) == best]
        log(f"land_cover: keeping {len(rows)} features at max_zoom {best}")
    for r in rows:
        tags = LAND_COVER.get(r.get("subtype"))
        if tags:
            area_feature(r["geom"], dict(tags), "land_cover")

    # 2. land (OSM natural=*): polygons add detail to land cover, points give named peaks
    for r in read(rel, "base", "land", far, ["subtype", "class", "names", "elevation"]):
        cls, g = r.get("class"), r["geom"]
        if g.geom_type == "Point":
            if cls == "peak" and name_of(r):
                t = {"natural": "peak", "name": name_of(r)}
                if r.get("elevation") is not None:
                    t["ele"] = str(r["elevation"])
                out.node(g.x, g.y, t)
                counts["peaks"] = counts.get("peaks", 0) + 1
        elif g.geom_type in ("Polygon", "MultiPolygon") and cls in NATURAL_LU | {"wood", "forest", "meadow", "tree_row"}:
            if cls == "tree_row":
                continue
            t = {"natural": "wood" if cls in ("wood", "forest") else cls}
            area_feature(g, t, "land")

    # 3. land use
    for r in read(rel, "base", "land_use", far, ["subtype", "class", "names"]):
        cls, sub = r.get("class"), r.get("subtype")
        if r["geom"].geom_type not in ("Polygon", "MultiPolygon") or not cls:
            continue
        if sub == "protected" or cls in ("protected_area", "national_park", "nature_reserve"):
            continue
        t = {"leisure": cls} if cls in LEISURE else {"natural": cls} if cls in NATURAL_LU else {"landuse": cls}
        if name_of(r):
            t["name"] = name_of(r)
        area_feature(r["geom"], t, "land_use")

    # 4. water: polygons → natural=water; rivers/streams/canals → waterway lines
    for r in read(rel, "base", "water", far, ["subtype", "class", "names", "is_intermittent"]):
        g, cls, sub = r["geom"], r.get("class"), r.get("subtype")
        if g.geom_type in ("Polygon", "MultiPolygon"):
            t = {"natural": "water"}
            if cls:
                t["water"] = cls
            if name_of(r):
                t["name"] = name_of(r)
            area_feature(g, t, "water")
        elif g.geom_type in ("LineString", "MultiLineString"):
            ww = cls if cls in ("river", "stream", "canal", "ditch", "drain") else sub if sub in ("river", "stream", "canal") else None
            if not ww:
                continue
            t = {"waterway": ww}
            if name_of(r):
                t["name"] = name_of(r)
            if r.get("is_intermittent"):
                t["intermittent"] = "yes"
            for ln in lines_only(g.intersection(far_box)):
                out.way(ln.coords, t)
                counts["waterways"] = counts.get("waterways", 0) + 1

    # 5. places: localities from divisions (town/village/hamlet labels)
    for r in read(rel, "divisions", "division", far, ["subtype", "class", "names", "population"]):
        g = r["geom"]
        if g.geom_type != "Point" or not name_of(r):
            continue
        sub, cls = r.get("subtype"), r.get("class")
        if sub == "locality":
            kind = cls if cls in ("city", "town", "village", "hamlet") else "village"
        elif sub == "neighborhood":
            kind = "suburb"
        else:
            continue
        t = {"place": kind, "name": name_of(r)}
        if r.get("population"):
            t["population"] = str(r["population"])
        out.node(g.x, g.y, t)
        counts["places"] = counts.get("places", 0) + 1

    # 6. roads (near): split at road_flags ranges so only the bridge/tunnel part is flagged
    for r in read(rel, "transportation", "segment", near, ["subtype", "class", "subclass", "names", "road_flags", "road_surface"]):
        g = r["geom"]
        if r.get("subtype") != "road" or g.geom_type != "LineString":
            continue
        cls = r.get("class") or "unclassified"
        hw = cls if cls in ROAD else "unclassified"
        if r.get("subclass") == "link" and hw in ("motorway", "trunk", "primary", "secondary", "tertiary"):
            hw += "_link"
        base = {"highway": hw}
        if r.get("subclass") in ("sidewalk", "crosswalk"):
            base["footway"] = r["subclass"]
        if name_of(r):
            base["name"] = name_of(r)
        surf = [s.get("value") for s in (r.get("road_surface") or []) if s.get("value") and not s.get("between")]
        if surf:
            base["surface"] = surf[0]
        ranges = []  # (a, b, flag)
        for f in r.get("road_flags") or []:
            for v in f.get("values") or []:
                if v in ("is_bridge", "is_tunnel"):
                    a_, b_ = f.get("between") or [0.0, 1.0]
                    ranges.append((a_, b_, "bridge" if v == "is_bridge" else "tunnel"))
        cuts = sorted({0.0, 1.0, *[x for a_, b_, _ in ranges for x in (a_, b_)]})
        for a_, b_ in zip(cuts, cuts[1:]):
            if b_ - a_ < 1e-9:
                continue
            piece = g if (a_, b_) == (0.0, 1.0) else substring(g, a_, b_, normalized=True)
            if piece.geom_type != "LineString" or piece.length == 0:
                continue
            t = dict(base)
            for ra, rb, flag in ranges:
                if ra <= a_ + 1e-9 and rb >= b_ - 1e-9:
                    t[flag] = "yes"
            out.way(piece.coords, t)
            counts["roads"] = counts.get("roads", 0) + 1
            if "bridge" in t:
                counts["road_bridges"] = counts.get("road_bridges", 0) + 1
            if "tunnel" in t:
                counts["road_tunnels"] = counts.get("road_tunnels", 0) + 1

    # 7. buildings (near)
    bcols = ["subtype", "class", "names", "height", "num_floors", "roof_shape", "roof_color", "roof_material",
             "facade_color", "facade_material", "roof_height", "is_underground", "min_height"]
    small = 0
    for r in read(rel, "buildings", "building", near, bcols):
        g = r["geom"]
        if r.get("is_underground") or g.geom_type not in ("Polygon", "MultiPolygon"):
            continue
        if a.min_building_area and area_m2(g, lat0) < a.min_building_area:
            small += 1
            continue
        t = {"building": r.get("class") or r.get("subtype") or "yes"}
        if r.get("height"):
            t["height"] = f"{r['height']:.1f}".rstrip("0").rstrip(".")
        if r.get("min_height"):
            t["min_height"] = f"{r['min_height']:.1f}".rstrip("0").rstrip(".")
        if r.get("num_floors"):
            t["building:levels"] = str(r["num_floors"])
        for src, dst in (("roof_shape", "roof:shape"), ("roof_color", "roof:colour"), ("roof_material", "roof:material"),
                         ("facade_color", "building:colour"), ("facade_material", "building:material")):
            if r.get(src):
                t[dst] = str(r[src])
        if r.get("roof_height"):
            t["roof:height"] = f"{r['roof_height']:.1f}".rstrip("0").rstrip(".")
        if name_of(r):
            t["name"] = name_of(r)
        counts["buildings"] = counts.get("buildings", 0) + out.polygon(g, t, split_multi=True)
    if small:
        log(f"dropped {small} footprints < {a.min_building_area} m²")

    doc = {"version": 0.6, "generator": "overture",
           "osm3s": {"copyright": "Overture Maps Foundation (ODbL/CDLA); includes OpenStreetMap data © OpenStreetMap contributors"},
           "overture": {"release": rel, "near": near, "far": far, "counts": counts},
           "elements": out.elements}
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w") as fh:
        json.dump(doc, fh, separators=(",", ":"))
    log(f"wrote {a.out} ({os.path.getsize(a.out) / 1048576:.1f} MB, {len(out.elements)} elements): {counts}")


if __name__ == "__main__":
    main()
