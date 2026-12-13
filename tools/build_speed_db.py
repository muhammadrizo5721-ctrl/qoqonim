#!/usr/bin/env python3
"""
Qo'qon atrofi 50 km uchun tezlik limiti bazasini yaratadi.

Manba: Geofabrik O'zbekiston OA'M ekstrakti (.osm.pbf) — OpenStreetMap ma'lumotlari (ODbL).
  https://download.geofabrik.de/asia/uzbekistan/uzbekistan-latest.osm.pbf

Qoidalar (O'zbekiston Yo'l harakati qoidalari, VMQ 172-son, 78-80-bandlar):
  - shaharlarda 60 km/soat, boshqa aholi punktlarida 70, shahardan tashqarida 100
  - maktablar atrofida 30, turar-joy hududlarida 20 (belgilangan bo'lsa)
OSM'da maxspeed/maxspeed:type teg bilan belgilangan limitlar birinchi o'rinda olinadi,
teg bo'lmasa yuqoridagi standartlar aholi punkti (place) va yo'l sinfiga qarab chiqariladi.

Ishlatish:
  python3 -m venv .venv && .venv/bin/pip install osmium
  .venv/bin/python tools/build_speed_db.py --pbf uzbekistan-latest.osm.pbf --out speed_limits.json
"""
import argparse, json, math, re, sys
from collections import Counter
from datetime import datetime, timezone

import osmium

CENTER_LAT, CENTER_LON = 40.5286, 70.9428
COS_LAT = math.cos(math.radians(CENTER_LAT))
# Taxminiy masofa (daraja^2) — chegara filtri uchun yetarli aniqlikda
def deg2(lat, lon):
    dx = (lon - CENTER_LON) * COS_LAT
    dy = lat - CENTER_LAT
    return dx * dx + dy * dy

CARRIAGE = {
    "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified",
    "residential", "living_street", "service",
    "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link",
}
NONCARRIAGE = {
    "pedestrian", "footway", "cycleway", "path", "bridleway", "corridor",
    "crossing", "platform", "construction", "proposed", "disused", "abandoned",
    "elevator", "escalator", "steps", "via_ferrata", "toll_gantry",
}
PLACE_TYPES = {"city", "town", "village", "suburb", "hamlet", "isolated_dwelling", "farm", "allotments"}
TYPE_LIMITS = {
    "urban": 60, "rural": 100, "motorway": 100, "living_street": 20,
    "trunk": 100, "primary": 100, "secondary": 100, "tertiary": 90,
}


def parse_speed(raw):
    """maxspeed qiymatini km/soat ga aylantiradi. None = aniqlab bo'lmadi (standart qo'llanadi)."""
    if raw is None:
        return None
    r = str(raw).strip().lower()
    if r in ("none", "no", "unlimited"):
        return 0  # cheklanmagan
    if r in ("walk",):
        return 5
    m = re.fullmatch(r"(\d+(?:\.\d+)?)", r)
    if m:
        return int(round(float(m.group(1))))
    if ":" in r:
        tail = r.split(":")[-1]
        if tail in TYPE_LIMITS:
            return TYPE_LIMITS[tail]
        m = re.search(r"(\d+)", tail)
        return int(m.group(1)) if m else None
    if r in TYPE_LIMITS:
        return TYPE_LIMITS[r]
    m = re.search(r"(\d+)", r)
    return int(m.group(1)) if m else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pbf", required=True)
    ap.add_argument("--out", default="speed_limits.json")
    ap.add_argument("--radius-m", type=int, default=50000)
    ap.add_argument("--thin-m", type=float, default=25.0)
    args = ap.parse_args()

    radius_deg = args.radius_m / 111320.0
    bbox = (CENTER_LAT - radius_deg - 0.2, CENTER_LON - radius_deg / COS_LAT - 0.25,
            CENTER_LAT + radius_deg + 0.2, CENTER_LON + radius_deg / COS_LAT + 0.25)
    limit_deg2 = (radius_deg * 1.04) ** 2  # ~52 km gacha bo'lgan nuqtalar ham olinadi (segmentlar uzilmasin)

    # ---- 1-o'tish: bbox ichidagi tugunlar + aholi punktlari (place) ----
    nodes = {}
    places = []  # [lat, lon, place_turi, name]

    class NodeHandler(osmium.SimpleHandler):
        def node(self, n):
            lat, lon = n.location.lat, n.location.lon
            if bbox[0] <= lat <= bbox[2] and bbox[1] <= lon <= bbox[3]:
                nodes[n.id] = (lat, lon)
            place = n.tags.get("place")
            if place in PLACE_TYPES and deg2(lat, lon) <= (radius_deg * 1.1) ** 2:
                places.append([round(lat, 5), round(lon, 5), place, (n.tags.get("name") or "")[:60]])

    NodeHandler().apply_file(args.pbf, locations=True)
    print(f"Tugunlar (bbox): {len(nodes)}, aholi punktlari: {len(places)}", file=sys.stderr)
    places.sort(key=lambda p: (p[2], p[3]))

    city_places = [(p[0], p[1]) for p in places if p[2] in ("city", "town")]
    village_places = [(p[0], p[1]) for p in places if p[2] in ("village", "suburb", "hamlet", "allotments")]

    def nearest_deg(lat, lon, pts):
        best = float("inf")
        for plat, plon in pts:
            dx = (lon - plon) * COS_LAT
            dy = lat - plat
            d = dx * dx + dy * dy
            if d < best:
                best = d
        return math.sqrt(best) * 111320.0

    def inferred_limit(highway, lat, lon):
        if highway == "living_street" or highway == "service":
            return 20
        if highway.endswith("_link"):
            return 90
        d_city = nearest_deg(lat, lon, city_places)
        if d_city <= 7000:
            return 60
        if highway == "residential":
            return 70
        d_village = nearest_deg(lat, lon, village_places)
        if d_village <= 2500:
            return 70
        return 100

    # ---- 2-o'tish: yo'llar ----
    out_ways = []
    stats = Counter()

    class WayHandler(osmium.SimpleHandler):
        def way(self, w):
            tags = w.tags
            highway = tags.get("highway")
            if not highway or highway in NONCARRIAGE:
                return
            has_explicit = any(tags.get(k) for k in ("maxspeed", "maxspeed:forward", "maxspeed:backward", "maxspeed:type"))
            if highway not in CARRIAGE and not has_explicit:
                return
            pts = []
            for node in w.nodes:
                loc = nodes.get(node.ref)
                if loc is None:
                    continue
                if deg2(loc[0], loc[1]) <= limit_deg2:
                    pts.append((round(loc[0], 5), round(loc[1], 5)))
            if len(pts) < 2:
                return
            # nuqtalarni siyraklashtirish (25 m dan kichik bo'laklar tashlab ketiladi)
            thinned = [pts[0]]
            for p in pts[1:-1]:
                dx = (p[1] - thinned[-1][1]) * COS_LAT * 111320.0
                dy = (p[0] - thinned[-1][0]) * 110540.0
                if dx * dx + dy * dy >= args.thin_m * args.thin_m:
                    thinned.append(p)
            if pts[-1] != thinned[-1]:
                thinned.append(pts[-1])
            if len(thinned) < 2:
                return

            # limit: belgidan (maxspeed) -> maxspeed:*:forward/backward -> maxspeed:type -> standart
            candidates = []
            source = 2
            for key in ("maxspeed", "maxspeed:forward", "maxspeed:backward"):
                v = parse_speed(tags.get(key))
                if v is not None:
                    candidates.append(v)
            if candidates:
                limit, source = min(candidates), 0
            else:
                v = parse_speed(tags.get("maxspeed:type"))
                if v is not None:
                    limit, source = v, 1
                else:
                    mid = thinned[len(thinned) // 2]
                    limit = inferred_limit(highway, mid[0], mid[1])
            name = (tags.get("name") or tags.get("ref") or "")[:60]
            out_ways.append([[[la, lo] for la, lo in thinned], limit, source, highway, name])
            stats[f"limit={limit}"] += 1
            stats[f"source={source}"] += 1
            stats[f"class={highway}"] += 1

    WayHandler().apply_file(args.pbf, locations=True)
    print(f"Yo'llar (50 km): {len(out_ways)}", file=sys.stderr)
    for k, v in sorted(stats.items()):
        print(f"  {k}: {v}", file=sys.stderr)

    db = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "OpenStreetMap (Geofabrik Uzbekistan extract), ODbL",
        "center": [CENTER_LAT, CENTER_LON],
        "radius_m": args.radius_m,
        "rules": "maxspeed belgilari; aks holda O'zbekiston standartlari: shahar 60, aholi punkti 70, shahardan tashqari 100, turar-joy hovli 20 km/soat",
        "places": places,
        "ways": out_ways,  # [[ [lat,lon],... ], limit_kmh(0=cheklanmagan), source(0=belgi,1=maxspeed:type,2=standart), highway, name]
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(db, f, ensure_ascii=False, separators=(",", ":"))
    print(f"Yozildi: {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
