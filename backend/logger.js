// Cloudflare Worker "lk-log": runs every 30 minutes.
//  1. saves every river gauge reading (our own history)
//  2. posts a Telegram alert when a gauge rises to alert / minor flood / major flood level
//  3. once a day saves the rain forecast per district, so we can later compare it with what really fell
// It also answers GET /history?gauge=NAME&days=7 for the website.
//
// Needs: a D1 database bound as DB, cron trigger "*/30 * * * *", and these variables:
//   TG_TOKEN (secret)  bot token from @BotFather
//   TG_CHAT  (text)    channel name like @lk_flood_alerts
//   ALLOWED_ORIGIN (text)  https://malindusathsara2025-cell.github.io

const BASE = 'https://services3.arcgis.com/J7ZFXmR8rSmQ3FGf/arcgis/rest/services/';
const key = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const MAX_AGE_MS = 3 * 3600000;       // only alert on readings from the last 3 hours
const REALERT_MS = 6 * 3600000;       // never repeat an alert for the same gauge within 6 hours

const TOWNS = {
  Ampara: [7.297, 81.682], Anuradhapura: [8.311, 80.404], Badulla: [6.993, 81.055], Batticaloa: [7.717, 81.700],
  Colombo: [6.927, 79.861], Galle: [6.054, 80.221], Gampaha: [7.084, 80.010], Hambantota: [6.124, 81.119],
  Jaffna: [9.662, 80.026], Kalutara: [6.585, 79.961], Kandy: [7.291, 80.634], Kegalle: [7.251, 80.346],
  Kilinochchi: [9.381, 80.377], Kurunegala: [7.487, 80.365], Mannar: [8.981, 79.904], Matale: [7.468, 80.623],
  Matara: [5.955, 80.555], Monaragala: [6.873, 81.351], Mullaitivu: [9.267, 80.814], 'Nuwara Eliya': [6.950, 80.789],
  Polonnaruwa: [7.940, 81.019], Puttalam: [8.036, 79.828], Ratnapura: [6.683, 80.399], Trincomalee: [8.587, 81.215],
  Vavuniya: [8.751, 80.497]
};

const LABEL = {
  1: { en: 'ALERT level', si: 'අනතුරු ඇඟවීමේ මට්ටම', ta: 'எச்சரிக்கை நிலை' },
  2: { en: 'MINOR FLOOD level', si: 'සුළු ගංවතුර මට්ටම', ta: 'சிறு வெள்ள நிலை' },
  3: { en: 'MAJOR FLOOD level', si: 'මහා ගංවතුර මට්ටම', ta: 'பெரு வெள்ள நிலை' }
};

async function arcgis(path) {
  const r = await fetch(BASE + path);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json();
  if (d.error) throw new Error('Service said: ' + (d.error.message || d.error.code));
  return d.features || [];
}

export function stateOf(level, a) {
  if (level == null) return -1;
  if (a.Major_Flood_Level != null && level >= a.Major_Flood_Level) return 3;
  if (a.Minor_Flood_Level != null && level >= a.Minor_Flood_Level) return 2;
  if (a.Alert_Level != null && level >= a.Alert_Level) return 1;
  return 0;
}

export function alertText(station, basin, state, level, unit, a) {
  const name = String(station).trim() + (basin ? ' (' + String(basin).trim() + ')' : '');
  const lv = level + ' ' + unit;
  const lim = [a.Alert_Level, a.Minor_Flood_Level, a.Major_Flood_Level].map(v => v == null ? '-' : v).join(' / ');
  return [
    '⚠️ ' + name + ': ' + LABEL[state].en + ' - water level ' + lv + ' (alert / minor / major: ' + lim + ' ' + unit + ').',
    name + ': ' + LABEL[state].si + ' - ජල මට්ටම ' + lv + '.',
    name + ': ' + LABEL[state].ta + ' - நீர்மட்டம் ' + lv + '.',
    'Not an official warning. Emergency: call 117. Official warnings: https://www.dmc.gov.lk/'
  ].join('\n');
}

async function sendTelegram(env, text) {
  if (!env.TG_TOKEN || !env.TG_CHAT) return false;
  const r = await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT, text, disable_web_page_preview: true })
  });
  return r.ok;
}

export async function collect(env, now = Date.now()) {
  const stations = await arcgis('hydrostations/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&returnGeometry=true&f=json');
  const readings = await arcgis('gauges_2_view/FeatureServer/0/query?where=1%3D1&outFields=gauge,water_level,rain_fall,CreationDate&orderByFields=CreationDate%20DESC&resultRecordCount=2000&returnGeometry=false&f=json');

  // 1. save readings (ignore ones we already have)
  const inserts = readings
    .map(r => r.attributes)
    .filter(r => r.gauge && r.CreationDate && r.water_level != null)
    .map(r => env.DB.prepare('INSERT OR IGNORE INTO readings (gauge, ts, level, rain) VALUES (?, ?, ?, ?)')
      .bind(key(r.gauge), r.CreationDate, r.water_level, r.rain_fall == null ? null : r.rain_fall));
  for (let i = 0; i < inserts.length; i += 50) await env.DB.batch(inserts.slice(i, i + 50));

  // keep a copy of the station list (location and flood levels) for later analysis
  for (const f of stations) {
    const a = f.attributes, g = f.geometry || {};
    await env.DB.prepare('INSERT INTO stations (gauge, name, basin, lat, lon, alert, minor, major, unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(gauge) DO UPDATE SET name = excluded.name, basin = excluded.basin, lat = excluded.lat, lon = excluded.lon, alert = excluded.alert, minor = excluded.minor, major = excluded.major, unit = excluded.unit')
      .bind(key(a.station), String(a.station).trim(), a.basin || null, g.y ?? null, g.x ?? null, a.Alert_Level ?? null, a.Minor_Flood_Level ?? null, a.Major_Flood_Level ?? null, a.Unit || 'm').run();
  }

  // 2. alerts on a rise in state
  const latest = {};
  readings.forEach(r => { const k = key(r.attributes.gauge); if (!latest[k]) latest[k] = r.attributes; });
  let sent = 0;
  for (const f of stations) {
    const a = f.attributes, k = key(a.station);
    const r = latest[k];
    if (!r || r.water_level == null || now - r.CreationDate > MAX_AGE_MS) continue;
    const state = stateOf(r.water_level, a);
    const prev = await env.DB.prepare('SELECT state, last_alert, alerted_state FROM status WHERE gauge = ?').bind(k).first();
    let lastAlert = prev ? prev.last_alert : 0;
    let alertedState = prev ? prev.alerted_state : 0;
    if (prev && state > prev.state && state >= 1) {
      // repeat alerts for the same level are held back for 6 hours, but a worse level is always sent at once
      const cooling = now - lastAlert < REALERT_MS;
      if (!cooling || state > alertedState) {
        const ok = await sendTelegram(env, alertText(a.station, a.basin, state, r.water_level, a.Unit || 'm', a));
        if (ok) { lastAlert = now; alertedState = state; sent++; }
      }
    }
    await env.DB.prepare('INSERT INTO status (gauge, state, updated, last_alert, alerted_state) VALUES (?, ?, ?, ?, ?) ON CONFLICT(gauge) DO UPDATE SET state = excluded.state, updated = excluded.updated, last_alert = excluded.last_alert, alerted_state = excluded.alerted_state')
      .bind(k, state, now, lastAlert, alertedState).run();
  }
  return { saved: inserts.length, alertsSent: sent };
}

export async function saveForecasts(env, now = Date.now()) {
  const names = Object.keys(TOWNS);
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + names.map(n => TOWNS[n][0]).join(',') +
    '&longitude=' + names.map(n => TOWNS[n][1]).join(',') +
    '&daily=precipitation_sum,precipitation_probability_max&timezone=Asia%2FColombo&forecast_days=3';
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json();
  const list = Array.isArray(d) ? d : [d];
  const stmts = [];
  list.forEach((loc, i) => loc.daily.time.forEach((day, j) => stmts.push(
    env.DB.prepare('INSERT OR IGNORE INTO forecasts (day, district, issued, rain_mm, chance) VALUES (?, ?, ?, ?, ?)')
      .bind(day, names[i], Math.floor(now / 86400000), loc.daily.precipitation_sum[j], loc.daily.precipitation_probability_max[j]))));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return stmts.length;
}

export default {
  async scheduled(event, env, ctx) {
    const now = event.scheduledTime || Date.now();
    ctx.waitUntil((async () => {
      try { console.log('collect', JSON.stringify(await collect(env, now))); } catch (e) { console.error('collect failed', e.message); }
      const d = new Date(now);
      if (d.getUTCHours() === 0 && d.getUTCMinutes() < 30) {   // about 05:30 Sri Lanka time, once a day
        try { console.log('forecasts', await saveForecasts(env, now)); } catch (e) { console.error('forecast failed', e.message); }
        await env.DB.prepare('DELETE FROM readings WHERE ts < ?').bind(now - 120 * 86400000).run();
      }
    })());
  },

  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Vary': 'Origin' };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname === '/history' && request.method === 'GET') {
      if (origin && origin !== env.ALLOWED_ORIGIN) return json({ error: 'Not allowed' }, 403);
      const gauge = key(url.searchParams.get('gauge'));
      const days = Math.min(Math.max(parseInt(url.searchParams.get('days') || '7', 10) || 7, 1), 60);
      if (!gauge) return json({ error: 'No gauge' }, 400);
      const rows = await env.DB.prepare('SELECT ts, level, rain FROM readings WHERE gauge = ? AND ts >= ? ORDER BY ts ASC LIMIT 3000')
        .bind(gauge, Date.now() - days * 86400000).all();
      return json({ gauge, days, rows: rows.results || [] });
    }
    if (url.pathname === '/export') {
      // private: for our own accuracy reports. Needs the EXPORT_KEY secret in the X-Key header.
      if (!env.EXPORT_KEY || request.headers.get('X-Key') !== env.EXPORT_KEY) return json({ error: 'Not allowed' }, 403);
      const table = url.searchParams.get('table');
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20000', 10) || 20000, 20000);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      let q;
      if (table === 'readings') q = env.DB.prepare('SELECT gauge, ts, level, rain FROM readings WHERE ts >= ? ORDER BY ts ASC, gauge ASC LIMIT ? OFFSET ?').bind(since, limit, offset);
      else if (table === 'forecasts') q = env.DB.prepare('SELECT day, district, issued, rain_mm, chance FROM forecasts ORDER BY day ASC, district ASC, issued ASC LIMIT ? OFFSET ?').bind(limit, offset);
      else if (table === 'stations') q = env.DB.prepare('SELECT * FROM stations');
      else return json({ error: 'table must be readings, forecasts or stations' }, 400);
      return json({ table, rows: (await q.all()).results || [] });
    }
    return json({ ok: true, service: 'lk-log' });
  }
};
