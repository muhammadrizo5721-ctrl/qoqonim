#!/usr/bin/env python3
"""
Qo'qon atrofi 20 km uchun POI (maktab, bog'cha, do'kon, restoran, usta...) bazasi.
Manba: Geofabrik O'zbekiston ekstrakti (.osm.pbf), OpenStreetMap (ODbL).
  python3 tools/build_speed_db.py bilan bir xil pbf ishlatiladi.

Ishlatish: .venv/bin/python tools/build_poi_db.py --pbf uzbekistan-latest.osm.pbf --out pois.json
"""
import argparse, json, math, sys
from collections import Counter
from datetime import datetime, timezone

import osmium

CENTER_LAT, CENTER_LON = 40.5286, 70.9428
COS_LAT = math.cos(math.radians(CENTER_LAT))


def deg2(lat, lon):
    dx = (lon - CENTER_LON) * COS_LAT
    dy = lat - CENTER_LAT
    return dx * dx + dy * dy


def categorize(tags):
    amenity = tags.get("amenity", "")
    shop = tags.get("shop", "")
    craft = tags.get("craft", "")
    if amenity in ("school", "college", "university", "language_school", "music_school", "driving_school"):
        return "school"
    if amenity in ("kindergarten", "childcare"):
        return "kindergarten"
    if amenity in ("restaurant", "cafe", "fast_food", "food_court"):
        return "restaurant"
    if craft or shop == "car_repair" or amenity == "car_repair":
        return "usta"
    if shop:
        return "shop"
    if amenity in ("pharmacy", "fuel", "place_of_worship", "marketplace", "hospital", "clinic",
                   "doctors", "dentist", "bank", "atm", "post_office"):
        return "other"
    if shop == "chemist":
        return "other"
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pbf", required=True)
    ap.add_argument("--out", default="pois.json")
    ap.add_argument("--radius-m", type=int, default=20000)
    args = ap.parse_args()

    radius_deg = args.radius_m / 111320.0
    max_deg2 = radius_deg ** 2
    bbox = (CENTER_LAT - radius_deg - 0.05, CENTER_LON - radius_deg / COS_LAT - 0.06,
            CENTER_LAT + radius_deg + 0.05, CENTER_LON + radius_deg / COS_LAT + 0.06)

    nodes = {}
    pois = []

    def addr_of(tags):
        parts = []
        if tags.get("addr:street"):
            parts.append(tags["addr:street"])
        if tags.get("addr:housenumber"):
            parts.append(tags["addr:housenumber"])
        return " ".join(parts)

    def push(lat, lon, tags):
        cat = categorize(tags)
        if not cat:
            return
        pois.append([
            round(lat, 5), round(lon, 5), cat,
            (tags.get("name") or "")[:70],
            (tags.get("shop") or tags.get("amenity") or tags.get("craft") or "")[:30],
            addr_of(tags)[:70],
            (tags.get("opening_hours") or "")[:50],
            (tags.get("phone") or tags.get("contact:phone") or "")[:30],
        ])

    class NodeHandler(osmium.SimpleHandler):
        def node(self, n):
            lat, lon = n.location.lat, n.location.lon
            if bbox[0] <= lat <= bbox[2] and bbox[1] <= lon <= bbox[3]:
                nodes[n.id] = (lat, lon)
            if deg2(lat, lon) <= max_deg2:
                push(lat, lon, n.tags)

    NodeHandler().apply_file(args.pbf, locations=True)
    print(f"Tugun POI: {len(pois)}, bbox tugunlar: {len(nodes)}", file=sys.stderr)

    class WayHandler(osmium.SimpleHandler):
        def way(self, w):
            if not categorize(w.tags):
                return
            pts = [nodes[n.ref] for n in w.nodes if n.ref in nodes]
            pts = [p for p in pts if deg2(p[0], p[1]) <= max_deg2 * 1.2]
            if not pts:
                return
            lat = sum(p[0] for p in pts) / len(pts)
            lon = sum(p[1] for p in pts) / len(pts)
            push(lat, lon, w.tags)

    WayHandler().apply_file(args.pbf, locations=True)

    counts = Counter(p[2] for p in pois)
    print(f"Jami POI: {len(pois)}  {dict(counts)}", file=sys.stderr)
    pois.sort(key=lambda p: (p[2], p[3]))

    db = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "OpenStreetMap (Geofabrik Uzbekistan extract), ODbL",
        "center": [CENTER_LAT, CENTER_LON],
        "radius_m": args.radius_m,
        "pois": pois,  # [lat, lng, cat, name, sub, addr, opening_hours, phone]
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(db, f, ensure_ascii=False, separators=(",", ":"))
    print(f"Yozildi: {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
