"""Data quality and forecast accuracy report for the Sri Lanka flood site.

Reads the history saved by the lk-log Worker and prints:
  1. Gauge data quality: stale gauges, gaps, stuck values, sudden jumps, impossible values.
  2. Forecast check: did the rain forecast for a district match the rain the nearby gauges recorded?

Uses only the Python standard library (Python 3.9 or newer).

Run it against your Worker:
    python accuracy_report.py --url https://lk-log.YOURNAME.workers.dev --key YOUR_EXPORT_KEY --days 30
Or against a local copy of the database:
    python accuracy_report.py --sqlite lk-log.db
"""
import argparse, json, math, sqlite3, statistics, sys, time, urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone

SL = timezone(timedelta(hours=5, minutes=30))
TOWNS = {
    'Ampara': (7.297, 81.682), 'Anuradhapura': (8.311, 80.404), 'Badulla': (6.993, 81.055), 'Batticaloa': (7.717, 81.700),
    'Colombo': (6.927, 79.861), 'Galle': (6.054, 80.221), 'Gampaha': (7.084, 80.010), 'Hambantota': (6.124, 81.119),
    'Jaffna': (9.662, 80.026), 'Kalutara': (6.585, 79.961), 'Kandy': (7.291, 80.634), 'Kegalle': (7.251, 80.346),
    'Kilinochchi': (9.381, 80.377), 'Kurunegala': (7.487, 80.365), 'Mannar': (8.981, 79.904), 'Matale': (7.468, 80.623),
    'Matara': (5.955, 80.555), 'Monaragala': (6.873, 81.351), 'Mullaitivu': (9.267, 80.814), 'Nuwara Eliya': (6.950, 80.789),
    'Polonnaruwa': (7.940, 81.019), 'Puttalam': (8.036, 79.828), 'Ratnapura': (6.683, 80.399), 'Trincomalee': (8.587, 81.215),
    'Vavuniya': (8.751, 80.497)}


def load_url(url, key, days):
    since = int((time.time() - days * 86400) * 1000)
    def get(table, **extra):
        rows, offset = [], 0
        while True:
            q = f"{url.rstrip('/')}/export?table={table}&offset={offset}&limit=20000&since={since}"
            req = urllib.request.Request(q, headers={'X-Key': key, 'User-Agent': 'lk-accuracy-report'})
            with urllib.request.urlopen(req, timeout=60) as r:
                part = json.load(r).get('rows', [])
            rows += part
            if table == 'stations' or len(part) < 20000:
                return rows
            offset += len(part)
    return get('stations'), get('readings'), get('forecasts')


def load_sqlite(path, days):
    db = sqlite3.connect(path); db.row_factory = sqlite3.Row
    since = int((time.time() - days * 86400) * 1000)
    q = lambda sql, *a: [dict(r) for r in db.execute(sql, a)]
    return q('SELECT * FROM stations'), q('SELECT gauge, ts, level, rain FROM readings WHERE ts >= ? ORDER BY ts', since), q('SELECT * FROM forecasts')


def quality(stations, readings, now_ms):
    by = defaultdict(list)
    for r in readings:
        by[r['gauge']].append(r)
    names = {s['gauge']: s for s in stations}
    flagged, fresh = [], 0
    for g in sorted(set(by) | set(names)):
        rows = sorted(by.get(g, []), key=lambda r: r['ts'])
        issues = []
        s = names.get(g)
        if s and None not in (s['alert'], s['minor'], s['major']) and not (s['alert'] <= s['minor'] <= s['major']):
            issues.append(f"flood levels look wrong: alert {s['alert']}, minor {s['minor']}, major {s['major']}")
        if not rows:
            flagged.append((g, issues + ['no readings saved'])); continue
        age_h = (now_ms - rows[-1]['ts']) / 3.6e6
        if age_h <= 12: fresh += 1
        else: issues.append(f'last reading {age_h:.0f} h ago')
        gaps = [(b['ts'] - a['ts']) / 3.6e6 for a, b in zip(rows, rows[1:])]
        if gaps:
            typical = statistics.median(gaps)
            big = [x for x in gaps if x > max(3 * typical, 3)]
            if big: issues.append(f'{len(big)} gap(s) in the data, longest {max(big):.0f} h (normal gap {typical:.1f} h)')
        # same value for a long time = probably a stuck sensor
        run, longest, start = 1, 1, 0
        for i in range(1, len(rows)):
            if rows[i]['level'] == rows[i - 1]['level']:
                run += 1
                if run > longest: longest, start = run, i - run + 1
            else: run = 1
        if longest >= 10:
            hours = (rows[start + longest - 1]['ts'] - rows[start]['ts']) / 3.6e6
            if hours >= 24: issues.append(f'same value ({rows[start]["level"]}) for {hours:.0f} h: possible stuck sensor')
        jumps = [(abs(b['level'] - a['level']), a, b) for a, b in zip(rows, rows[1:])
                 if a['level'] is not None and b['level'] is not None and (b['ts'] - a['ts']) <= 3.6e6]
        bigj = [j for j in jumps if j[0] > 1.0]
        if bigj:
            j = max(bigj, key=lambda x: x[0])
            when = datetime.fromtimestamp(j[2]['ts'] / 1000, SL).strftime('%d %b %H:%M')
            issues.append(f'{len(bigj)} jump(s) of more than 1 unit within an hour, largest {j[0]:.2f} ({when}): possible bad reading')
        bad = [r for r in rows if r['level'] is not None and (r['level'] < 0 or r['level'] > 60)]
        if bad: issues.append(f'{len(bad)} impossible value(s) such as {bad[0]["level"]}')
        if issues: flagged.append((g, issues))
    return len(set(by) | set(names)), fresh, flagged


def nearest_town(lat, lon):
    return min(TOWNS, key=lambda t: math.hypot(TOWNS[t][0] - lat, (TOWNS[t][1] - lon) * math.cos(math.radians(lat))))


def forecast_check(stations, readings, forecasts, threshold=10.0):
    town_of = {s['gauge']: nearest_town(s['lat'], s['lon']) for s in stations if s.get('lat') is not None}
    obs = defaultdict(lambda: defaultdict(list))   # (district, day) -> gauge -> rain values
    for r in readings:
        if r['rain'] is None or r['gauge'] not in town_of: continue
        day = datetime.fromtimestamp(r['ts'] / 1000, SL).strftime('%Y-%m-%d')
        obs[(town_of[r['gauge']], day)][r['gauge']].append(r['rain'])
    pairs = []
    for f in forecasts:
        issued_day = datetime.fromtimestamp(f['issued'] * 86400, timezone.utc).strftime('%Y-%m-%d')
        if f['day'] <= issued_day or f['rain_mm'] is None: continue          # keep only forecasts made on an earlier day
        g = obs.get((f['district'], f['day']))
        if not g: continue
        # We do not know if 'rain' is per reading or running total, so use the largest value each gauge reported that day
        seen = max(max(v) for v in g.values())
        pairs.append((f['district'], f['day'], f['rain_mm'], seen, len(g)))
    return pairs


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--url'); ap.add_argument('--key'); ap.add_argument('--sqlite')
    ap.add_argument('--days', type=int, default=30)
    a = ap.parse_args()
    if a.sqlite: stations, readings, forecasts = load_sqlite(a.sqlite, a.days)
    elif a.url and a.key: stations, readings, forecasts = load_url(a.url, a.key, a.days)
    else: sys.exit('Give --url and --key, or --sqlite')
    now_ms = int(time.time() * 1000)
    print(f'Loaded {len(readings)} readings, {len(stations)} stations, {len(forecasts)} forecast rows (last {a.days} days)\n')

    total, fresh, flagged = quality(stations, readings, now_ms)
    print('1. GAUGE DATA QUALITY')
    print(f'   {fresh} of {total} gauges have a reading from the last 12 hours; {len(flagged)} have problems.')
    for g, issues in flagged:
        print(f'   - {g}')
        for i in issues: print(f'       * {i}')
    print()

    pairs = forecast_check(stations, readings, forecasts)
    print('2. FORECAST CHECK (forecast made the day before vs the largest rain value a nearby gauge reported)')
    if len(pairs) < 20:
        print(f'   Only {len(pairs)} day-pairs so far. Keep collecting (about 2 to 4 weeks), then run again.')
    else:
        err = [abs(p[2] - p[3]) for p in pairs]
        print(f'   {len(pairs)} district-days compared. Average difference: {statistics.mean(err):.1f} mm, median {statistics.median(err):.1f} mm.')
        hit = sum(1 for p in pairs if p[2] >= 10 and p[3] >= 10)
        miss = sum(1 for p in pairs if p[2] < 10 and p[3] >= 10)
        false = sum(1 for p in pairs if p[2] >= 10 and p[3] < 10)
        print(f'   Heavy rain (10 mm or more): forecast and gauges agreed {hit} times, rain was missed {miss} times, false alarms {false} times.')
        print('   Note: gauge "rain" may be a running total or per reading, so treat these numbers as rough until we confirm what it means.')
    print('\nThis report checks consistency. It cannot prove a reading is true: compare a few gauges with the Irrigation Department site yourself.')


if __name__ == '__main__':
    main()
