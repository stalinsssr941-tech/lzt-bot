// ─── LZT Monitor Bot ─────────────────────────────────────────────────────────
// Запуск: node bot.js
// Зависимости: npm install node-telegram-bot-api pg dotenv

require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");

const TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_ID = Number(process.env.BOT_ADMIN_ID || process.env.TELEGRAM_ADMIN_ID || "0");
// Токен LZT можно задать целиком (LZT_TOKEN) или по частям: LZT_TOKEN_1, LZT_TOKEN_2, LZT_TOKEN_3 ...
// (удобно, если токен очень длинный и консоль сервера не даёт ввести его одной строкой).
// Части склеиваются по номерам, пробелы и переносы внутри частей убираются.
function readLztToken() {
  const whole = (process.env.LZT_TOKEN || "").replace(/\s+/g, "");
  if (whole) return whole;
  let out = "";
  for (let i = 1; i <= 30; i++) {
    const part = process.env[`LZT_TOKEN_${i}`] ?? process.env[`LZT_TOKEN_PART${i}`];
    if (part) out += part.replace(/\s+/g, "");
  }
  return out;
}
const LZT_TOKEN = readLztToken();
console.log(`🔑 LZT токен: ${LZT_TOKEN ? `загружен, длина ${LZT_TOKEN.length} символов` : "НЕ задан"}`);
const LZT_BASE = "https://prod-api.lzt.market";

if (!TOKEN) { console.error("❌ BOT_TOKEN не задан в .env"); process.exit(1); }
if (!ADMIN_ID) { console.error("❌ BOT_ADMIN_ID не задан в .env"); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("❌ DATABASE_URL не задан в .env"); process.exit(1); }

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", (err) => console.error("PG pool error:", err.message));

// Одна неперехваченная ошибка не должна ронять бота.
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));
process.on("uncaughtException", (err) => console.error("Uncaught exception:", err));

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    console.log(`${sig}: останавливаюсь...`);
    try { await bot.stopPolling(); } catch {}
    try { await pool.end(); } catch {}
    process.exit(0);
  });
}

// Экранирование спецсимволов Telegram Markdown (для текста вне *жирного* / _курсива_).
const esc = (s) => String(s ?? "").replace(/([_*`\[])/g, "\\$1");

async function query(sql, params = []) {
  const client = await pool.connect();
  try {
    return await client.query(sql, params);
  } finally {
    client.release();
  }
}

// ─── DB Init ──────────────────────────────────────────────────────────────────

async function initDb() {
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_my_listings (
      item_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      price_usd REAL NOT NULL DEFAULT 0,
      price_rub INTEGER NOT NULL DEFAULT 0,
      country TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      spam_type TEXT NOT NULL DEFAULT 'other',
      item_origin TEXT NOT NULL DEFAULT 'autoreg',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_competitor_prices (
      id SERIAL PRIMARY KEY,
      item_id TEXT NOT NULL,
      seller_name TEXT NOT NULL,
      seller_id TEXT NOT NULL,
      price_usd REAL NOT NULL,
      price_rub INTEGER NOT NULL,
      country TEXT NOT NULL,
      title TEXT NOT NULL,
      seen_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_notified (
      item_id TEXT PRIMARY KEY,
      price_usd REAL NOT NULL,
      notified_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_auto_sticky (
      item_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  // Migrations
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS price_usd REAL NOT NULL DEFAULT 0`).catch(() => {});
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS price_rub INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS spam_type TEXT NOT NULL DEFAULT 'other'`).catch(() => {});
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS item_origin TEXT NOT NULL DEFAULT 'autoreg'`).catch(() => {});
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS auto_bump_period INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS tier TEXT`).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_sales (
      item_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      price_usd REAL NOT NULL DEFAULT 0,
      country TEXT NOT NULL DEFAULT '??',
      item_origin TEXT NOT NULL DEFAULT 'autoreg',
      spam_type TEXT NOT NULL DEFAULT 'other',
      sold_at TIMESTAMPTZ NOT NULL,
      published_at TIMESTAMPTZ,
      PRIMARY KEY (item_id, sold_at)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS lzt_price_history (
      id SERIAL PRIMARY KEY,
      item_id TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT '??',
      spam_type TEXT NOT NULL DEFAULT 'other',
      old_price REAL NOT NULL,
      new_price REAL NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS is_sticky INTEGER`);
  await query(`ALTER TABLE lzt_my_listings ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ`);
  console.log("✅ DB ready");
}

// ─── LZT API ──────────────────────────────────────────────────────────────────
// Лимиты LZT (из официальной документации): обычные GET — 300/мин, НЕ-GET — всего 30/мин,
// поиск по категории — 20/мин (пауза 3 сек), /{id}/edit — 1000/мин.
// Поэтому подъём / закреп / автоподъём / смена цены делаются ОДНИМ массовым запросом
// POST /items/bulk-action (до 5000 аккаунтов за раз), а не по одному запросу на аккаунт.

const REQUEST_TIMEOUT_MS = 60_000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Достаёт текст ошибки из ответа API (errors / error), либо null если ошибки нет.
function errText(data) {
  const e = data?.errors ?? data?.error;
  if (!e) return null;
  const first = Array.isArray(e) ? e[0] : e;
  return typeof first === "string" ? first : JSON.stringify(first);
}

function apiResult(data) {
  const e = errText(data);
  return e ? { ok: false, error: e } : { ok: true };
}

// Единый запрос к LZT: таймаут + повтор при 429 (учитывает retry-after).
async function lztFetch(method, path, { params, body, json } = {}) {
  const url = new URL(LZT_BASE + path);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const headers = { Authorization: `Bearer ${LZT_TOKEN}` };
  let payload;
  if (json) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(json);
  } else if (body) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(body).toString();
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url.toString(), {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 429) {
      const retryAfter = parseInt(res.headers.get("retry-after") || "10", 10);
      const wait = Math.min(Math.max(retryAfter || 10, 1), 120) * 1000;
      console.warn(`⚠️ LZT rate limit на ${method} ${path}, жду ${wait / 1000}с...`);
      await sleep(wait);
      continue;
    }
    let data = null;
    try { data = await res.json(); } catch { /* пустое или не-JSON тело */ }
    return { ok: res.ok, status: res.status, data };
  }
  return { ok: false, status: 429, data: { errors: ["Слишком много запросов (429), попытки исчерпаны"] } };
}

async function lztGet(path, params = {}) {
  const { ok, status, data } = await lztFetch("GET", path, { params });
  if (!ok) {
    const e = errText(data);
    throw new Error(`LZT ${path} → ${status}${e ? ": " + e : ""}`);
  }
  return data ?? {};
}

// Запросы на запись: не бросают исключение на HTTP-ошибках, а возвращают объект с errors.
async function lztWrite(method, path, body) {
  const { ok, status, data } = await lztFetch(method, path, { body });
  if (!ok && !errText(data)) return { errors: [`HTTP ${status}`] };
  return data ?? {};
}

const lztPost = (path, body = {}) => lztWrite("POST", path, body);
const lztPut = (path, body = {}) => lztWrite("PUT", path, body);
const lztDelete = (path) => lztWrite("DELETE", path);

// Массовое действие: bump | stick | unstick | auto-bump (hour) | edit-price (price, currency)
// LZT ставит действие в очередь (queued) и выполняет на своей стороне.
async function lztBulk(action, itemIds, extra = {}) {
  const ids = itemIds.map(Number).filter(n => Number.isFinite(n));
  if (ids.length === 0) return { ok: true, count: 0 };
  let total = 0;
  for (let i = 0; i < ids.length; i += 5000) {
    const chunk = ids.slice(i, i + 5000);
    const { ok, status, data } = await lztFetch("POST", "/items/bulk-action", { json: { item_ids: chunk, action, ...extra } });
    const e = errText(data);
    if (!ok || e) return { ok: false, error: e || `HTTP ${status}`, count: total };
    total += Number(data?.items_count ?? chunk.length);
  }
  return { ok: true, count: total };
}

const bulkBump = (ids) => lztBulk("bump", ids);
const bulkStick = (ids, stick) => lztBulk(stick ? "stick" : "unstick", ids);
const bulkAutoBump = (ids, hour) => lztBulk("auto-bump", ids, { hour: Number(hour) });

// Смена цены: массово; если массовый запрос не прошёл — по одному (лимит edit 1000/мин, это быстро).
async function bulkPrice(ids, priceStr) {
  const r = await lztBulk("edit-price", ids, { price: String(priceStr), currency: "usd" });
  if (r.ok) return r;
  console.warn("bulk edit-price не прошёл, меняю по одному:", r.error);
  const res = await runInBatches(ids, (id) => setPriceItem(String(id), priceStr), null, 10);
  return res.ok > 0 ? { ok: true, count: res.ok } : { ok: false, error: res.firstError ?? r.error, count: 0 };
}

async function setPriceItem(itemId, priceUsd) {
  return apiResult(await lztPut(`/${itemId}/edit`, { price: priceUsd, currency: "usd" }));
}

// Отключение автоподъёма — только по одному (массово «выключить» нельзя), лимит LZT 30 запросов/мин.
async function disableAutoBump(itemId) {
  return apiResult(await lztDelete(`/${itemId}/auto-bump`));
}

// ─── Свои объявления ──────────────────────────────────────────────────────────

const NON_ACTIVE_STATES = new Set(["paid", "closed", "deleted", "awaiting", "pending_deletion", "closed_inactive", "pre_upload", "pre_active", "discount_request"]);

async function fetchMyListings() {
  const all = [];
  const seen = new Set();
  const push = (arr) => {
    for (const it of arr) {
      const id = String(it?.item_id ?? "");
      if (!id || seen.has(id)) continue;
      const st = String(it.item_state ?? "").toLowerCase();
      if (st && NON_ACTIVE_STATES.has(st)) continue;
      seen.add(id);
      all.push(it);
    }
  };
  for (let page = 1; page <= 100; page++) {
    const data = await lztGet("/user/items", { page });
    // Закреплённые могут приходить отдельным списком — без него они «пропадали» бы из выдачи.
    if (page === 1 && Array.isArray(data.stickyItems)) push(data.stickyItems);
    const items = data.items ?? [];
    push(items);
    console.log(`fetchMyListings page=${page} fetched=${items.length}`);
    if (!data.hasNextPage || items.length === 0) break;
    await sleep(350);
  }
  return all;
}

// ─── Продажи (точные данные LZT: список «оплаченных» аккаунтов с датой покупки) ──

const toIso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

async function fetchPaidSince(start, end, maxPages) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await lztGet("/user/items", {
      show: "paid",
      filter_by_buyer_operation_date: "true",
      paid_startDate: toIso(start),
      paid_endDate: toIso(end),
      page,
    });
    const items = data.items ?? [];
    out.push(...items);
    if (!data.hasNextPage || items.length === 0) break;
    await sleep(350);
  }
  return out;
}

async function syncSales() {
  const last = await getSetting("sales_sync_ts");
  const now = new Date();
  const start = last ? new Date(Date.parse(last) - 30 * 60_000) : new Date(Date.now() - 31 * 86_400_000);
  const paid = await fetchPaidSince(start, now, last ? 15 : 80);
  let added = 0;
  for (const it of paid) {
    const op = Number(it.buyer?.operation_date ?? 0);
    if (!op) continue;
    const soldAt = new Date(op * 1000);
    if (soldAt < start) continue; // на случай, если API проигнорирует фильтр по дате
    const r = await query(
      `INSERT INTO lzt_sales (item_id, title, price_usd, country, item_origin, spam_type, sold_at, published_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [String(it.item_id), String(it.title ?? ""), Number(it.price ?? 0), it.telegram_country ?? "??",
       it.item_origin ?? "autoreg", getSpamType(it), soldAt, it.published_date ? new Date(Number(it.published_date) * 1000) : null]
    );
    added += r.rowCount ?? 0;
  }
  await setSetting("sales_sync_ts", now.toISOString());
  return added;
}

// ─── Поиск конкурентов (фильтры на стороне LZT — один запрос на страну) ──────────
// Сравниваем только с: авторег, без спама, без пароля, без спам-блока по гео.
// (spam=no без allow_geo_spamblock уже исключает гео-спамблок)

let _searchChain = Promise.resolve();
let _lastSearchAt = 0;
function searchGate() { // поиск по категории: не чаще раза в 3 сек
  const p = _searchChain.then(async () => {
    const w = _lastSearchAt + 3200 - Date.now();
    if (w > 0) await sleep(w);
    _lastSearchAt = Date.now();
  });
  _searchChain = p.catch(() => {});
  return p;
}

// Свои объявления нужно исключать из поиска (иначе самое дешёвое на рынке — это ты сам).
function buildOwn(items) {
  const ids = new Set();
  const sellerIds = new Set();
  for (const i of items) {
    ids.add(String(i.item_id));
    const sid = i.seller?.user_id;
    if (sid !== undefined && sid !== null) sellerIds.add(String(sid));
  }
  return { ids, sellerIds };
}

function isOwnItem(item, own) {
  if (!own) return false;
  if (own.ids.has(String(item.item_id))) return true;
  const sid = item.seller?.user_id;
  return sid !== undefined && sid !== null && own.sellerIds.has(String(sid));
}

async function fetchCheapestCompetitor(country, own) {
  for (let page = 1; page <= 3; page++) {
    await searchGate();
    const data = await lztGet("/telegram", {
      "origin[]": "autoreg",
      spam: "no",
      password: "no",
      "country[]": country,
      order_by: "price_to_up",
      currency: "usd",
      page,
    });
    const items = data.items ?? [];
    const match = items.find(i => !isOwnItem(i, own));
    if (match) return match;
    if (!data.hasNextPage || items.length === 0) break;
  }
  return null;
}

// ─── Профиль и отзывы ─────────────────────────────────────────────────────────

let _myUserId = null;
async function getMyUserId() {
  if (_myUserId) return _myUserId;
  const data = await lztGet("/me");
  _myUserId = data?.user?.user_id ?? null;
  if (!_myUserId) throw new Error("не удалось определить ID профиля LZT");
  return _myUserId;
}

// ─── Settings (key/value в БД) ────────────────────────────────────────────────

async function getSetting(key) {
  const row = await query(`SELECT value FROM lzt_settings WHERE key = $1`, [key]);
  return row.rows.length > 0 ? row.rows[0].value : null;
}

async function setSetting(key, value) {
  await query(
    `INSERT INTO lzt_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, String(value)]
  );
}

// Авто-снижение: ключ настройки — страна (например "US"). Старые ключи вида «US::clean::0.50»
// приводятся к «US»; если для страны было несколько целей — берётся бóльшая (безопаснее для маржи).
async function getAutoUndercutSettings() {
  const raw = await getSetting("auto_undercut");
  const out = new Map();
  if (!raw) return out;
  try {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      const cc = k.split("::")[0];
      const prev = out.get(cc);
      if (prev === undefined || parseFloat(v) > parseFloat(prev)) out.set(cc, v);
    }
  } catch { /* повреждённые настройки — считаем пустыми */ }
  return out;
}

async function saveAutoUndercutSettings(settings) {
  await setSetting("auto_undercut", JSON.stringify(Object.fromEntries(settings)));
}

// ─── Batch runner (резерв, если массовый запрос недоступен) ─────────────────────

async function runInBatches(items, fn, onProgress, concurrency = 5) {
  let ok = 0, fail = 0, firstError;
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(item =>
      Promise.resolve().then(() => fn(item)).catch(err => ({ ok: false, error: String(err?.message ?? err) }))
    ));
    for (const res of results) {
      if (res.ok) ok++;
      else { fail++; if (!firstError && res.error) firstError = res.error; }
    }
    if (onProgress) onProgress(Math.min(i + concurrency, items.length), items.length);
    if (i + concurrency < items.length) await sleep(120);
  }
  return { ok, fail, firstError };
}


// ─── Helpers ──────────────────────────────────────────────────────────────────

function getSpamType(item) {
  if (item._spam_type) return item._spam_type;
  const sb = item.telegram_spam_block;
  if (sb !== null && sb !== undefined) {
    const n = typeof sb === "number" ? sb : parseInt(String(sb), 10);
    if (n === -1) return "clean";
    if (n !== 0 && !isNaN(n)) {
      const title = (item.title ?? "").toLowerCase();
      if ((title.includes("гео") || title.includes("geo")) && (title.includes("спам") || title.includes("spam"))) return "geo";
      return "spam";
    }
  }
  const title = (item.title ?? "").toLowerCase();
  if (title.includes("без спам") || title.includes("no spam") || title.includes("без spam") || title.includes("без блока")) return "clean";
  if ((title.includes("гео") || title.includes("geo")) && (title.includes("спам") || title.includes("spam"))) return "geo";
  if (title.includes("спам") || title.includes("spam") || title.includes("спамблок")) return "spam";
  return "other";
}

function spamTypeName(t) {
  if (t === "spam") return "Спам блок";
  if (t === "geo") return "Спам по гео";
  if (t === "clean") return "Без спам блока";
  return "Без категории";
}

function priceBucket(usd) {
  return (Math.round(usd * 4) / 4).toFixed(2);
}

function groupKey(country, spamType, priceUsd) {
  return `${country}::${spamType}::${priceBucket(priceUsd)}`;
}

function parseGroupKey(gk) {
  const [country, spamType, price] = gk.split("::");
  return { country: country ?? "??", spamType: spamType ?? "other", price: price ?? "0.00" };
}

function groupLabel(gk) {
  const { country, spamType, price } = parseGroupKey(gk);
  return `${country} | ${spamTypeName(spamType)} | ~$${price}`;
}

function fmtPrice(usd, rub) {
  return `${Number(usd).toFixed(2)}$ / ${rub}₽`;
}


const bot = new TelegramBot(TOKEN, {
  polling: {
    interval: 300,
    autoStart: true,
    params: { timeout: 30, limit: 100 },
  },
});
console.log("🤖 LZT Monitor Bot started");

let _lastPollingErrorLog = 0;
bot.on("polling_error", (err) => {
  if (Date.now() - _lastPollingErrorLog > 30_000) {
    _lastPollingErrorLog = Date.now();
    console.error("Telegram polling error:", err?.message ?? err);
  }
});

// Если Telegram не смог разобрать Markdown (например, в названии есть _ или *) —
// повторяем отправку обычным текстом, а не теряем сообщение.
const _isParseError = (err) => /can't parse entities/i.test(String(err?.message ?? err));
const _send = bot.sendMessage.bind(bot);
bot.sendMessage = async (chatId, text, opts = {}) => {
  try {
    return await _send(chatId, text, opts);
  } catch (err) {
    if (opts?.parse_mode && _isParseError(err)) {
      const { parse_mode, ...rest } = opts;
      return _send(chatId, text, rest);
    }
    throw err;
  }
};
const _edit = bot.editMessageText.bind(bot);
bot.editMessageText = async (text, opts = {}) => {
  try {
    return await _edit(text, opts);
  } catch (err) {
    if (opts?.parse_mode && _isParseError(err)) {
      const { parse_mode, ...rest } = opts;
      return _edit(text, rest);
    }
    throw err;
  }
};

// Уведомление админу, которое никогда не бросает исключение.
async function notify(text, opts = {}) {
  try {
    return await bot.sendMessage(ADMIN_ID, text, opts);
  } catch (err) {
    console.error("notify failed:", err?.message ?? err);
    return null;
  }
}

function onHandlerError(err, chatId) {
  console.error("Handler error:", err);
  if (chatId) bot.sendMessage(chatId, `❌ Ошибка: ${String(err?.message ?? err).slice(0, 300)}`).catch(() => {});
}

// ─── Подписи и форматирование ─────────────────────────────────────────────────

const TZ = process.env.BOT_TZ || "Europe/Moscow";
const usd = (n) => `$${Number(n ?? 0).toFixed(2)}`;
const fmtDate = (d) => new Date(d).toLocaleString("ru-RU", { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const flag = (cc) => /^[A-Z]{2}$/.test(cc ?? "")
  ? String.fromCodePoint(...[...cc].map(c => 0x1F1E6 + c.charCodeAt(0) - 65))
  : "🌍";
const hasSpam = (t) => t === "spam" || t === "geo";
const ORIGIN_NAMES = {
  autoreg: "авторег", phishing: "фиш", personal: "личный", brute: "брут", stealer: "стилер",
  resale: "перепродажа", dummy: "дамми", self_registration: "саморег", retrieve_via_support: "саппорт",
};
// «🇺🇸 US» — без спам-блока, «🇺🇸 US spam» — со спам-блоком; не-авторег помечается в скобках (фиш и т.д.)
function accLabel(country, spamType, origin) {
  let s = `${flag(country)} ${country}`;
  if (hasSpam(spamType)) s += " spam";
  if (origin && origin !== "autoreg") s += ` (${ORIGIN_NAMES[origin] ?? origin})`;
  return s;
}

// Условие «авторег без спам-блока» — именно с такими аккаунтами работают цены/авто-снижение/авто-закреп.
const CLEAN_AUTOREG = `status = 'active' AND item_origin = 'autoreg' AND spam_type NOT IN ('spam','geo')`;

// ─── Состояние диалога (бот однопользовательский) ─────────────────────────────

const userState = new Map();
let _lastSyncAt = 0;
let _listingsCache = null;

// ─── Синхронизация своих объявлений с БД ──────────────────────────────────────

// Синхронизации идут строго по очереди (монитор и проверка после действий не должны писать историю цен дважды)
let _syncLock = Promise.resolve();
function syncListings(items) {
  const run = _syncLock.then(() => syncListingsInner(items));
  _syncLock = run.catch(() => {});
  return run;
}

async function syncListingsInner(items) {
  const ids = items.map(i => String(i.item_id));
  const prevRows = ids.length
    ? (await query(`SELECT item_id, price_usd, status FROM lzt_my_listings WHERE item_id = ANY($1::text[])`, [ids])).rows
    : [];
  const prev = new Map(prevRows.map(r => [String(r.item_id), r]));
  let priceChanges = 0;

  for (const it of items) {
    const itemId = String(it.item_id);
    const price = Number(it.price ?? 0);
    const country = it.telegram_country ?? "??";
    const spam = getSpamType(it);
    const p = prev.get(itemId);

    // История цен: любое изменение цены (бота, ручное, на сайте) фиксируется один раз
    if (p && p.status === "active" && Math.abs(Number(p.price_usd) - price) >= 0.005) {
      await query(
        `INSERT INTO lzt_price_history (item_id, country, spam_type, old_price, new_price) VALUES ($1,$2,$3,$4,$5)`,
        [itemId, country, spam, Number(p.price_usd), price]
      );
      priceChanges++;
    }

    const sticky = it.is_sticky === undefined || it.is_sticky === null ? null : (it.is_sticky ? 1 : 0);
    await query(
      `INSERT INTO lzt_my_listings
         (item_id, title, price_usd, price_rub, country, status, item_origin, spam_type, auto_bump_period, is_sticky, published_at)
       VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$8,$9,$10)
       ON CONFLICT (item_id) DO UPDATE SET
         title=EXCLUDED.title, price_usd=EXCLUDED.price_usd, price_rub=EXCLUDED.price_rub, country=EXCLUDED.country,
         status='active', item_origin=EXCLUDED.item_origin, spam_type=EXCLUDED.spam_type,
         auto_bump_period=EXCLUDED.auto_bump_period, is_sticky=EXCLUDED.is_sticky,
         published_at=COALESCE(EXCLUDED.published_at, lzt_my_listings.published_at), updated_at=NOW()`,
      [itemId, String(it.title ?? itemId), price, Number(it.rub_price ?? 0), country,
       it.item_origin ?? "autoreg", spam, Number(it.auto_bump_period ?? 0), sticky,
       it.published_date ? new Date(Number(it.published_date) * 1000) : null]
    );
  }
  _lastSyncAt = Date.now();
  return { priceChanges };
}

async function refreshFromApi() {
  const items = await fetchMyListings();
  _listingsCache = items;
  await syncListings(items);
  return items;
}

// ─── Отправка / редактирование сообщений ──────────────────────────────────────

const kb = (rows) => ({ inline_keyboard: rows });

async function show(chatId, msgId, text, markup) {
  const opts = { parse_mode: "Markdown", ...(markup ? { reply_markup: markup } : {}) };
  if (msgId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...opts });
      return msgId;
    } catch (err) {
      if (/not modified/i.test(String(err?.message ?? err))) return msgId;
      // не получилось отредактировать (например, сообщение удалено) — отправим новое
    }
  }
  const m = await bot.sendMessage(chatId, text, opts);
  return m.message_id;
}

// Отправить действие в LZT → дождаться, пока оно реально применится (по свежим данным) → вернуть итог.
async function applyAndVerify(chatId, msgId, { title, ids, apply, check }) {
  let mid = await show(chatId, msgId, `${title}\n\n⏳ Отправляю в LZT: ${ids.length} шт...`);
  const r = await apply();
  if (!r.ok) {
    await show(chatId, mid, `${title}\n\n❌ LZT вернул ошибку: ${esc(r.error)}`);
    return { ok: false, done: 0, total: ids.length, mid };
  }
  let done = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(attempt === 0 ? 4000 : 6000);
    const items = await refreshFromApi();
    const byId = new Map(items.map(i => [String(i.item_id), i]));
    done = ids.filter(id => { const it = byId.get(String(id)); return it && check(it); }).length;
    if (done >= ids.length) break;
    mid = await show(chatId, mid, `${title}\n\n⏳ LZT обрабатывает... ${done} / ${ids.length}`);
  }
  return { ok: true, done, total: ids.length, mid };
}

// ─── Клавиатуры ───────────────────────────────────────────────────────────────

function mainKeyboard() {
  return {
    keyboard: [
      [{ text: "📋 Мои объявления" }, { text: "🔄 Проверка" }],
      [{ text: "💰 Прибыль" }, { text: "📈 История изменений" }],
      [{ text: "⚙️ Управление объявлениями" }, { text: "⭐ Отзывы" }],
    ],
    resize_keyboard: true,
  };
}

const MENU_BUTTONS = [
  "📋 Мои объявления", "🔄 Проверка", "💰 Прибыль",
  "📈 История изменений", "⚙️ Управление объявлениями", "⭐ Отзывы",
];

function manageKeyboard() {
  return kb([
    [{ text: "🚀 Автоподнятие", callback_data: "ab_menu" }],
    [{ text: "📌 Автозакреп", callback_data: "as_menu" }],
    [{ text: "💸 Снизить цену", callback_data: "pr_menu" }],
    [{ text: "🤖 Авто-снижение цены", callback_data: "au_menu" }],
  ]);
}

async function showManage(chatId, mid) {
  await show(chatId, mid, `⚙️ *Управление объявлениями*\n\nВыбери действие:`, manageKeyboard());
}

// ─── 📋 Мои объявления ────────────────────────────────────────────────────────

async function cmdMyListings(chatId, mid) {
  const rows = (await query(
    `SELECT country, spam_type, item_origin, count(*)::int AS cnt, min(price_usd) AS pmin, max(price_usd) AS pmax
     FROM lzt_my_listings WHERE status = 'active' GROUP BY country, spam_type, item_origin`
  )).rows;

  const groups = new Map();
  for (const r of rows) {
    const label = accLabel(r.country, r.spam_type, r.item_origin);
    const g = groups.get(label) ?? { label, cnt: 0, pmin: Infinity, pmax: 0, fish: r.item_origin !== "autoreg" };
    g.cnt += r.cnt;
    g.pmin = Math.min(g.pmin, Number(r.pmin));
    g.pmax = Math.max(g.pmax, Number(r.pmax));
    groups.set(label, g);
  }
  const list = [...groups.values()].sort((a, b) => (a.fish - b.fish) || (b.cnt - a.cnt));
  const total = list.reduce((s, g) => s + g.cnt, 0);

  const lines = list.map(g => {
    const price = g.pmin === g.pmax ? usd(g.pmin) : `${usd(g.pmin)}–${usd(g.pmax)}`;
    return `${g.label} — *${g.cnt} шт* · ${price}`;
  });
  const age = _lastSyncAt ? Math.max(0, Math.round((Date.now() - _lastSyncAt) / 60000)) : null;
  await show(chatId, mid,
    `📋 *Мои объявления: ${total} шт*\n\n${lines.join("\n") || "📭 Нет активных объявлений"}` +
    (age !== null ? `\n\n🕐 Данные обновлены ${age === 0 ? "только что" : `${age} мин назад`}` : "")
  );
}

// ─── 🔄 Проверка ──────────────────────────────────────────────────────────────

async function waitMonitorIdle(maxMs) {
  const t0 = Date.now();
  while (_monitorRunning && Date.now() - t0 < maxMs) await sleep(500);
}

async function salesStats(interval) {
  const r = await query(
    `SELECT count(*)::int AS cnt, COALESCE(sum(price_usd),0) AS sum FROM lzt_sales WHERE sold_at > NOW() - $1::interval`,
    [interval]
  );
  return { cnt: r.rows[0].cnt, sum: Number(r.rows[0].sum) };
}

async function cmdCheck(chatId) {
  const mid = await show(chatId, null, "🔄 Обновляю данные из LZT...");
  let warn = "";
  try {
    if (_monitorRunning) await waitMonitorIdle(60_000);
    else await runMonitor(true);
  } catch (err) {
    warn = `\n\n⚠️ Не удалось обновить: ${esc(err.message)}`;
  }
  const active = (await query(`SELECT count(*)::int AS c FROM lzt_my_listings WHERE status = 'active'`)).rows[0].c;
  const s = await salesStats("2 hours");
  await show(chatId, mid,
    `📊 *Проверка*\n\n` +
    `📦 Сейчас аккаунтов: *${active}*\n` +
    `🛒 Продано за 2 часа: *${s.cnt} шт*\n` +
    `💵 Прибыль за 2 часа: *${usd(s.sum)}*` + warn
  );
}

// ─── 💰 Прибыль ───────────────────────────────────────────────────────────────

const PERIODS = [["24 часа", "1 day"], ["7 дней", "7 days"], ["30 дней", "30 days"]];

async function cmdProfit(chatId, mid) {
  await show(chatId, mid, `💰 *Прибыль*\n\nЧто показать?`, kb([[
    { text: "📦 Аккаунты", callback_data: "pf_acc" },
    { text: "💵 Деньги", callback_data: "pf_money" },
  ]]));
}

async function profitAccounts(chatId, mid) {
  const lines = [];
  for (const [label, interval] of PERIODS) {
    const sold = await salesStats(interval);
    const up = (await query(
      `SELECT (SELECT count(*) FROM lzt_my_listings WHERE status = 'active' AND published_at > NOW() - $1::interval)
            + (SELECT count(*) FROM lzt_sales WHERE published_at > NOW() - $1::interval) AS c`,
      [interval]
    )).rows[0].c;
    lines.push(`*${label}*\n  ⬆️ Залито: *${up} шт*\n  🛒 Продано: *${sold.cnt} шт*`);
  }
  await show(chatId, mid, `📦 *Аккаунты*\n\n${lines.join("\n\n")}`, kb([[{ text: "⬅️ Назад", callback_data: "pf_back" }]]));
}

async function profitMoney(chatId, mid) {
  const lines = [];
  for (const [label, interval] of PERIODS) {
    const s = await salesStats(interval);
    lines.push(`*${label}:* ${usd(s.sum)}  (${s.cnt} шт)`);
  }
  await show(chatId, mid,
    `💵 *Прибыль (деньги)*\n\n${lines.join("\n")}\n\n_Сумма цен проданных аккаунтов, без вычета комиссии LZT._`,
    kb([[{ text: "⬅️ Назад", callback_data: "pf_back" }]])
  );
}

// ─── 📈 История изменений (только изменения цен) ───────────────────────────────

async function cmdHistory(chatId, mid) {
  const rows = (await query(
    `SELECT to_char(date_trunc('minute', changed_at AT TIME ZONE $1), 'DD.MM HH24:MI') AS ts,
            country, spam_type, round(old_price::numeric, 2) AS o, round(new_price::numeric, 2) AS n, count(*)::int AS c
     FROM lzt_price_history
     GROUP BY date_trunc('minute', changed_at AT TIME ZONE $1), country, spam_type, round(old_price::numeric, 2), round(new_price::numeric, 2)
     ORDER BY date_trunc('minute', changed_at AT TIME ZONE $1) DESC
     LIMIT 25`,
    [TZ]
  )).rows;
  if (rows.length === 0) {
    await show(chatId, mid, "📈 *История изменений*\n\nПока цены не менялись.");
    return;
  }
  const lines = rows.map(r => {
    const diff = Number(r.n) - Number(r.o);
    const sign = diff < 0 ? "−" : "+";
    return `🕐 ${r.ts} · ${accLabel(r.country, r.spam_type, "autoreg")} · ${r.c} шт\n    $${r.o} → $${r.n} (${sign}$${Math.abs(diff).toFixed(2)})`;
  });
  await show(chatId, mid, `📈 *История изменений цен*\n\n${lines.join("\n")}`);
}

// ─── 🚀 Автоподнятие ──────────────────────────────────────────────────────────

const AB_HOURS = [1, 2, 3, 6, 12, 24];

async function showAbMenu(chatId, mid) {
  const rows = (await query(
    `SELECT country, count(*)::int AS cnt, count(*) FILTER (WHERE auto_bump_period > 0)::int AS bumped
     FROM lzt_my_listings WHERE status = 'active' GROUP BY country ORDER BY cnt DESC`
  )).rows;
  const total = rows.reduce((s, r) => s + r.cnt, 0);
  const bumped = rows.reduce((s, r) => s + r.bumped, 0);
  const buttons = [[{ text: `🚀 Поднять сейчас все (${total})`, callback_data: "ab_now" }]];
  for (const r of rows) {
    buttons.push([{ text: `${flag(r.country)} ${r.country} — ${r.cnt} шт · автоподнятие: ${r.bumped}`, callback_data: `ab_c_${r.country}` }]);
  }
  buttons.push([{ text: bumped > 0 ? `🗑 Сбросить все автоподнятия (${bumped})` : "🗑 Сбросить (автоподнятий нет)", callback_data: bumped > 0 ? "ab_reset" : "noop" }]);
  buttons.push([{ text: "⬅️ Назад", callback_data: "mg_menu" }]);
  await show(chatId, mid,
    `🚀 *Автоподнятие*\n\nВыбери страну, затем количество аккаунтов и интервал.\nСейчас с автоподнятием: *${bumped}* из ${total}`,
    kb(buttons)
  );
}

async function showAbCountry(chatId, mid, userId, country) {
  userState.set(userId, { action: "ab", country });
  const r = (await query(
    `SELECT count(*)::int AS cnt, count(*) FILTER (WHERE auto_bump_period > 0)::int AS bumped
     FROM lzt_my_listings WHERE status = 'active' AND country = $1`, [country]
  )).rows[0];
  const qty = (n) => ({ text: `${n} шт`, callback_data: `ab_q_${n}` });
  await show(chatId, mid,
    `🚀 *Автоподнятие: ${flag(country)} ${country}*\n\nАккаунтов: *${r.cnt}*, уже с автоподнятием: *${r.bumped}*\n\nСколько аккаунтов поднимать?`,
    kb([
      [qty(3), qty(5), qty(10), qty(20)],
      [{ text: `Все (${r.cnt})`, callback_data: "ab_q_all" }, { text: "✏️ Своё число", callback_data: "ab_q_custom" }],
      [{ text: "⬅️ Назад", callback_data: "ab_menu" }],
    ])
  );
}

async function abPick(country, qty) {
  const r = await query(
    `SELECT item_id FROM lzt_my_listings WHERE status = 'active' AND country = $1
     ORDER BY (auto_bump_period > 0) ASC, (item_origin = 'autoreg') DESC, (spam_type IN ('spam','geo')) ASC, price_usd DESC
     ${qty ? "LIMIT $2" : ""}`,
    qty ? [country, qty] : [country]
  );
  return r.rows.map(x => String(x.item_id));
}

async function askAbInterval(chatId, mid, userId) {
  const st = userState.get(userId);
  if (!st || st.action !== "ab") { await show(chatId, mid, "⚠️ Сначала выбери страну в меню автоподнятия."); return; }
  const ids = await abPick(st.country, st.qty);
  if (ids.length === 0) { await show(chatId, mid, `📭 Нет объявлений для ${st.country}.`); return; }
  st.n = ids.length;
  await show(chatId, mid,
    `🚀 *Автоподнятие: ${flag(st.country)} ${st.country}*\n\nБудет поднято аккаунтов: *${ids.length}*\n` +
    `_Беру сначала те, где автоподнятия ещё нет: авторег без спама, дороже → дешевле._\n\nКак часто поднимать?`,
    kb([
      AB_HOURS.slice(0, 3).map(h => ({ text: `каждый ${h} ч`, callback_data: `ab_h_${h}` })),
      AB_HOURS.slice(3).map(h => ({ text: `каждые ${h} ч`, callback_data: `ab_h_${h}` })),
      [{ text: "❌ Отмена", callback_data: "cancel" }],
    ])
  );
}

async function applyAb(chatId, mid, userId, hours) {
  const st = userState.get(userId);
  if (!st || st.action !== "ab") { await show(chatId, mid, "⚠️ Сначала выбери страну в меню автоподнятия."); return; }
  const ids = await abPick(st.country, st.qty);
  userState.delete(userId);
  const title = `🚀 *Автоподнятие ${flag(st.country)} ${st.country}* · каждые ${hours} ч`;
  const res = await applyAndVerify(chatId, mid, { title, ids, apply: () => bulkAutoBump(ids, hours), check: (it) => Number(it.auto_bump_period) > 0 });
  if (!res.ok) return;
  await show(chatId, res.mid,
    `${title}\n\n✅ Автоподнятие включено: *${res.done}* из ${res.total}` +
    (res.done < res.total ? `\n⚠️ Часть аккаунтов LZT не принял (возможно, лимит слотов автоподнятия). Освободить слоты можно кнопкой «Сбросить» в меню.` : "")
  );
}

async function resetAutoBumps(chatId, mid) {
  const ids = (await query(`SELECT item_id FROM lzt_my_listings WHERE status = 'active' AND auto_bump_period > 0`)).rows.map(r => String(r.item_id));
  if (ids.length === 0) { await show(chatId, mid, "🗑 Автоподнятий нет — сбрасывать нечего."); return; }
  let ok = 0, fail = 0, lastErr = "";
  for (let i = 0; i < ids.length; i++) {
    const r = await disableAutoBump(ids[i]).catch(err => ({ ok: false, error: err.message }));
    if (r.ok) {
      ok++;
      await query(`UPDATE lzt_my_listings SET auto_bump_period = 0 WHERE item_id = $1`, [ids[i]]);
    } else { fail++; lastErr = r.error; }
    if ((i + 1) % 10 === 0) await show(chatId, mid, `🗑 *Сбрасываю автоподнятие...*\n\n⏳ ${i + 1} / ${ids.length}`);
    if (i < ids.length - 1) await sleep(2200); // лимит LZT на отключение: ~30 в минуту
  }
  await show(chatId, mid, `🗑 *Автоподнятие сброшено*\n\n✅ Освобождено слотов: *${ok}*` + (fail ? `\n❌ Ошибок: ${fail} (${esc(lastErr)})` : ""));
}

// ─── 📌 Автозакреп ────────────────────────────────────────────────────────────

async function showAsMenu(chatId, mid) {
  const rows = (await query(
    `SELECT country, count(*)::int AS elig, count(*) FILTER (WHERE is_sticky = 1)::int AS stuck
     FROM lzt_my_listings WHERE ${CLEAN_AUTOREG} GROUP BY country ORDER BY elig DESC`
  )).rows;
  const tracked = Number((await query(`SELECT count(*)::int AS c FROM lzt_auto_sticky`)).rows[0].c);
  const stuckAll = rows.reduce((s, r) => s + r.stuck, 0);
  const buttons = rows.map(r => [{ text: `${flag(r.country)} ${r.country} — закреплено ${r.stuck} из ${r.elig}`, callback_data: `as_c_${r.country}` }]);
  if (buttons.length === 0) buttons.push([{ text: "📭 Нет авторег без спама", callback_data: "noop" }]);
  buttons.push([{ text: stuckAll + tracked > 0 ? "🗑 Сбросить все автозакрепы" : "🗑 Сбросить (закрепов нет)", callback_data: stuckAll + tracked > 0 ? "as_ra" : "noop" }]);
  buttons.push([{ text: "⬅️ Назад", callback_data: "mg_menu" }]);
  await show(chatId, mid,
    `📌 *Автозакреп*\n\nВыбери страну и сколько аккаунтов закрепить (авторег без спама).\n` +
    `Бот поддерживает закреп каждые 5 минут, а при продаже сам закрепляет замену.`,
    kb(buttons)
  );
}

async function showAsCountry(chatId, mid, userId, country) {
  userState.set(userId, { action: "as", country });
  const r = (await query(
    `SELECT count(*)::int AS elig, count(*) FILTER (WHERE is_sticky = 1)::int AS stuck
     FROM lzt_my_listings WHERE ${CLEAN_AUTOREG} AND country = $1`, [country]
  )).rows[0];
  const qty = (n) => ({ text: `${n} шт`, callback_data: `as_q_${n}` });
  await show(chatId, mid,
    `📌 *Автозакреп: ${flag(country)} ${country}*\n\nДоступно (авторег без спама): *${r.elig}*, закреплено: *${r.stuck}*\n\nСколько закрепить? (заменит текущий выбор по стране)`,
    kb([
      [qty(3), qty(5), qty(10), qty(20)],
      [{ text: `Все (${r.elig})`, callback_data: "as_q_all" }, { text: "✏️ Своё число", callback_data: "as_q_custom" }],
      [{ text: "🗑 Сбросить закрепы этой страны", callback_data: "as_rc" }],
      [{ text: "⬅️ Назад", callback_data: "as_menu" }],
    ])
  );
}

async function applyAs(chatId, mid, country, qty) {
  const elig = (await query(
    `SELECT item_id, title FROM lzt_my_listings WHERE ${CLEAN_AUTOREG} AND country = $1 ORDER BY price_usd ASC ${qty ? "LIMIT $2" : ""}`,
    qty ? [country, qty] : [country]
  )).rows;
  const title = `📌 *Автозакреп ${flag(country)} ${country}*`;
  if (elig.length === 0) { await show(chatId, mid, `${title}\n\n📭 Нет авторег без спама для этой страны.`); return; }

  const newIds = elig.map(r => String(r.item_id));
  const newSet = new Set(newIds);
  const prev = (await query(
    `SELECT item_id FROM lzt_my_listings
     WHERE status = 'active' AND country = $1 AND (is_sticky = 1 OR item_id IN (SELECT item_id FROM lzt_auto_sticky))`, [country]
  )).rows.map(r => String(r.item_id));
  const toUnstick = prev.filter(id => !newSet.has(id));

  await query(`DELETE FROM lzt_auto_sticky WHERE item_id IN (SELECT item_id FROM lzt_my_listings WHERE country = $1)`, [country]);
  for (const r of elig) {
    await query(`INSERT INTO lzt_auto_sticky (item_id, title) VALUES ($1,$2) ON CONFLICT (item_id) DO NOTHING`, [r.item_id, r.title]);
  }
  if (toUnstick.length > 0) await bulkStick(toUnstick, false);

  const res = await applyAndVerify(chatId, mid, {
    title, ids: newIds, apply: () => bulkStick(newIds, true),
    check: (it) => it.is_sticky === undefined || !!it.is_sticky,
  });
  if (!res.ok) return;
  await show(chatId, res.mid,
    `${title}\n\n✅ Закреплено: *${res.done}* из ${res.total}` +
    (toUnstick.length ? `\n📌❌ Откреплено лишних: ${toUnstick.length}` : "") +
    (res.done < res.total ? `\n⚠️ Часть аккаунтов LZT не закрепил (возможно, лимит закрепов).` : "")
  );
}

async function resetSticky(chatId, mid, country) {
  const where = country ? `AND country = $1` : "";
  const params = country ? [country] : [];
  const ids = (await query(
    `SELECT item_id FROM lzt_my_listings
     WHERE status = 'active' ${where} AND (is_sticky = 1 OR item_id IN (SELECT item_id FROM lzt_auto_sticky))`, params
  )).rows.map(r => String(r.item_id));
  await query(
    country
      ? `DELETE FROM lzt_auto_sticky WHERE item_id IN (SELECT item_id FROM lzt_my_listings WHERE country = $1)`
      : `DELETE FROM lzt_auto_sticky`,
    params
  );
  const title = `🗑 *Сброс автозакрепа${country ? ` ${flag(country)} ${country}` : ""}*`;
  if (ids.length === 0) { await show(chatId, mid, `${title}\n\nЗакрепов нет — сбрасывать нечего.`); return; }
  const res = await applyAndVerify(chatId, mid, {
    title, ids, apply: () => bulkStick(ids, false), check: (it) => it.is_sticky === undefined || !it.is_sticky,
  });
  if (!res.ok) return;
  await show(chatId, res.mid, `${title}\n\n✅ Откреплено: *${res.done}* из ${res.total}`);
}

// ─── 💸 Снизить цену ──────────────────────────────────────────────────────────

const POOL_SQL = {
  clean: `AND spam_type NOT IN ('spam','geo')`,
  spam: `AND spam_type IN ('spam','geo')`,
  all: ``,
};
const POOL_NAME = { clean: "без спама", spam: "со спамом", all: "все авторег" };

async function showPrMenu(chatId, mid) {
  const rows = (await query(
    `SELECT country, count(*)::int AS cnt, min(price_usd) AS pmin
     FROM lzt_my_listings WHERE status = 'active' AND item_origin = 'autoreg' GROUP BY country ORDER BY cnt DESC`
  )).rows;
  const buttons = rows.map(r => [{ text: `${flag(r.country)} ${r.country} — ${r.cnt} шт · от ${usd(r.pmin)}`, callback_data: `pr_c_${r.country}` }]);
  if (buttons.length === 0) buttons.push([{ text: "📭 Нет авторег объявлений", callback_data: "noop" }]);
  buttons.push([{ text: "⬅️ Назад", callback_data: "mg_menu" }]);
  await show(chatId, mid, `💸 *Снизить цену*\n\nВыбери страну. Меняются только *авторег* — фиш и остальные не трогаю.`, kb(buttons));
}

async function showPrCountry(chatId, mid, country) {
  const r = (await query(
    `SELECT count(*) FILTER (WHERE spam_type NOT IN ('spam','geo'))::int AS clean,
            count(*) FILTER (WHERE spam_type IN ('spam','geo'))::int AS spam, count(*)::int AS total
     FROM lzt_my_listings WHERE status = 'active' AND item_origin = 'autoreg' AND country = $1`, [country]
  )).rows[0];
  await show(chatId, mid,
    `💸 *Снизить цену: ${flag(country)} ${country}*\n\nКакие аккаунты менять?`,
    kb([
      [{ text: `Без спама (${r.clean})`, callback_data: "pr_p_clean" }],
      [{ text: `Со спамом (${r.spam})`, callback_data: "pr_p_spam" }],
      [{ text: `Все авторег (${r.total})`, callback_data: "pr_p_all" }],
      [{ text: "⬅️ Назад", callback_data: "pr_menu" }],
    ])
  );
}

async function applyPrice(chatId, country, pool, priceStr) {
  const ids = (await query(
    `SELECT item_id FROM lzt_my_listings WHERE status = 'active' AND item_origin = 'autoreg' AND country = $1 ${POOL_SQL[pool] ?? ""}`, [country]
  )).rows.map(r => String(r.item_id));
  const title = `💸 *Цена ${flag(country)} ${country}* (${POOL_NAME[pool]}) → $${priceStr}`;
  if (ids.length === 0) { await show(chatId, null, `${title}\n\n📭 Нет подходящих аккаунтов.`); return; }
  const target = parseFloat(priceStr);
  const res = await applyAndVerify(chatId, null, {
    title, ids, apply: () => bulkPrice(ids, priceStr), check: (it) => Math.abs(Number(it.price) - target) < 0.005,
  });
  if (!res.ok) return;
  await show(chatId, res.mid, `${title}\n\n✅ Цена изменена: *${res.done}* из ${res.total}` + (res.done < res.total ? `\n⚠️ Остальные LZT ещё обрабатывает — проверь через минуту в «Истории изменений».` : ""));
}

// ─── 🤖 Авто-снижение цены ────────────────────────────────────────────────────

const AU_RULE = "авторег, без спама, без пароля, без спам-блока по гео";

async function showAuMenu(chatId, mid) {
  const settings = await getAutoUndercutSettings();
  const rows = (await query(
    `SELECT country, count(*)::int AS cnt FROM lzt_my_listings WHERE ${CLEAN_AUTOREG} GROUP BY country ORDER BY cnt DESC`
  )).rows;
  const buttons = rows.map(r => {
    const t = settings.get(r.country);
    return [{ text: `${t ? `✅ ${flag(r.country)} ${r.country} → $${t}` : `❌ ${flag(r.country)} ${r.country} — выкл`} [${r.cnt} шт]`, callback_data: `au_s_${r.country}` }];
  });
  if (buttons.length === 0) buttons.push([{ text: "📭 Нет авторег без спама", callback_data: "noop" }]);
  buttons.push([{ text: settings.size > 0 ? `🗑 Сбросить авто-снижение (${settings.size})` : "🗑 Сбросить (ничего не включено)", callback_data: settings.size > 0 ? "au_reset" : "noop" }]);
  buttons.push([{ text: "⬅️ Назад", callback_data: "mg_menu" }]);
  await show(chatId, mid,
    `🤖 *Авто-снижение цены*\n\n` +
    `Мои аккаунты (*авторег без спама*) сравниваются только с рынком: _${AU_RULE}_. ` +
    `Фиш и дешёвые аккаунты не учитываются и не меняются.\n\n` +
    `Цена = цена самого дешёвого конкурента −$0.01, но не ниже заданной.\n\nВыбери страну:`,
    kb(buttons)
  );
}

async function auSelect(chatId, mid, userId, country) {
  const settings = await getAutoUndercutSettings();
  const target = settings.get(country);
  if (target) {
    await show(chatId, mid,
      `🤖 *Авто-снижение ${flag(country)} ${country}*\n\nНижняя цена: *$${target}*\n\nЧто сделать?`,
      kb([[
        { text: "✏️ Изменить цену", callback_data: `au_set_${country}` },
        { text: "❌ Выключить", callback_data: `au_off_${country}` },
      ], [{ text: "⬅️ Назад", callback_data: "au_menu" }]])
    );
  } else {
    userState.set(userId, { action: "au_price", country });
    await show(chatId, mid, `🤖 *Авто-снижение ${flag(country)} ${country}*\n\nДо какой минимальной цены (USD) можно снижать?\n\nНапример: \`0.45\``);
  }
}

// ─── ⭐ Отзывы (только негативные) ─────────────────────────────────────────────

const stripBb = (s) => String(s ?? "").replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
const fbName = (f) => f.from_user?.username ?? `ID ${f.from_user_id}`;

async function cmdReviews(chatId, mid) {
  const uid = await getMyUserId();
  const data = await lztGet("/feedback", { user_id: uid, type: "negative", exclude_automatic: "true", limit: 20 });
  const list = (data.feedbacks ?? []).filter(f => !f.is_deleted);
  if (list.length === 0) { await show(chatId, mid, "⭐ *Негативные отзывы*\n\n🎉 Негативных отзывов нет."); return; }
  const buttons = list.map(f => {
    const text = `👤 ${fbName(f)} · ${fmtDate(Number(f.feedback_date) * 1000)} · ${stripBb(f.message).slice(0, 30)}`;
    return [{ text: text.slice(0, 60), callback_data: `rv_${f.feedback_id}` }];
  });
  await show(chatId, mid, `⭐ *Негативные отзывы: ${list.length}*\n\nНажми на человека, чтобы открыть отзыв:`, kb(buttons));
}

async function showReview(chatId, mid, fid) {
  const data = await lztGet(`/feedback/${fid}`);
  const f = data.feedback;
  if (!f) { await show(chatId, mid, "⚠️ Отзыв не найден."); return; }
  await show(chatId, mid,
    `⭐ *Негативный отзыв*\n\n👤 ${esc(fbName(f))}\n🕐 ${fmtDate(Number(f.feedback_date) * 1000)}\n🧾 Аккаунт: ${f.item_id}\n\n${esc(stripBb(f.message)) || "_без текста_"}`,
    kb([[{ text: "⬅️ К списку", callback_data: "rv_list" }]])
  );
}

// ─── Обработчик сообщений ─────────────────────────────────────────────────────

async function handleMessage(msg) {
  const id = msg.from?.id;
  const text = msg.text;
  if (!id || id !== ADMIN_ID) return;
  if (!text) return;

  let state = userState.get(id);
  if (state && (text.startsWith("/") || MENU_BUTTONS.includes(text))) { userState.delete(id); state = undefined; }

  if (state && ["pr_price", "au_price"].includes(state.action)) {
    const price = parseFloat(text.trim().replace(",", "."));
    if (isNaN(price) || price <= 0) { await bot.sendMessage(id, "❌ Введи корректную цену, например: *0.45*", { parse_mode: "Markdown" }); return; }
    userState.delete(id);
    if (state.action === "pr_price") { await applyPrice(id, state.country, state.pool, price.toFixed(2)); return; }
    const settings = await getAutoUndercutSettings();
    settings.set(state.country, price.toFixed(2));
    await saveAutoUndercutSettings(settings);
    await bot.sendMessage(id,
      `✅ *Авто-снижение включено*\n\n${flag(state.country)} ${state.country}\n💸 Нижняя цена: *$${price.toFixed(2)}*\n\nПрименится при ближайшей проверке (раз в 5 мин) или сразу по кнопке «🔄 Проверка».`,
      { parse_mode: "Markdown", reply_markup: manageKeyboard() }
    );
    return;
  }

  if (state && ["as_custom", "ab_custom"].includes(state.action)) {
    const n = parseInt(text.trim(), 10);
    if (!n || n < 1 || n > 5000) { await bot.sendMessage(id, "❌ Введи число аккаунтов, например: *7*", { parse_mode: "Markdown" }); return; }
    if (state.action === "as_custom") { userState.delete(id); await applyAs(id, null, state.country, n); return; }
    userState.set(id, { action: "ab", country: state.country, qty: n });
    await askAbInterval(id, null, id);
    return;
  }

  if (text === "/start") {
    await bot.sendMessage(id,
      `👋 *LZT Monitor*\n\nСлежу за твоими аккаунтами и рынком, проверка каждые *5 минут*.\n\n${LZT_TOKEN ? "✅ API подключён" : "⚠️ LZT_TOKEN не найден"}`,
      { parse_mode: "Markdown", reply_markup: mainKeyboard() }
    );
  } else if (text === "📋 Мои объявления") {
    await cmdMyListings(id, null);
  } else if (text === "🔄 Проверка") {
    await cmdCheck(id);
  } else if (text === "💰 Прибыль") {
    await cmdProfit(id, null);
  } else if (text === "📈 История изменений") {
    await cmdHistory(id, null);
  } else if (text === "⚙️ Управление объявлениями") {
    await showManage(id, null);
  } else if (text === "⭐ Отзывы") {
    const mid = await show(id, null, "⏳ Загружаю отзывы...");
    await cmdReviews(id, mid);
  }
}

bot.on("message", (msg) => {
  handleMessage(msg).catch(err => onHandlerError(err, msg.chat?.id ?? msg.from?.id));
});

// ─── Callback Query ───────────────────────────────────────────────────────────

async function handleCallback(q) {
  const id = q.from?.id;
  if (!id || id !== ADMIN_ID) return;
  await bot.answerCallbackQuery(q.id).catch(() => {});
  const data = q.data ?? "";
  const chatId = q.message?.chat.id ?? id;
  const mid = q.message?.message_id;

  if (data === "noop") return;
  if (data === "cancel") { userState.delete(id); await show(chatId, mid, "❌ Отменено."); return; }
  if (data === "mg_menu") return showManage(chatId, mid);

  // Прибыль
  if (data === "pf_acc") return profitAccounts(chatId, mid);
  if (data === "pf_money") return profitMoney(chatId, mid);
  if (data === "pf_back") return cmdProfit(chatId, mid);

  // Отзывы
  if (data === "rv_list") return cmdReviews(chatId, mid);
  if (data.startsWith("rv_")) return showReview(chatId, mid, data.slice(3));

  // Автоподнятие
  if (data === "ab_menu") return showAbMenu(chatId, mid);
  if (data === "ab_now") {
    const total = (await query(`SELECT count(*)::int AS c FROM lzt_my_listings WHERE status = 'active'`)).rows[0].c;
    return show(chatId, mid, `🚀 *Поднять сейчас*\n\nБудет поднято: *${total} аккаунтов*\n\nПодтвердить?`,
      kb([[{ text: "✅ Да, поднять", callback_data: "ab_now_go" }, { text: "❌ Отмена", callback_data: "cancel" }]]));
  }
  if (data === "ab_now_go") {
    const ids = (await query(`SELECT item_id FROM lzt_my_listings WHERE status = 'active'`)).rows.map(r => String(r.item_id));
    const r = await bulkBump(ids);
    return show(chatId, mid, r.ok
      ? `🚀 *Поднятие запущено*\n\n✅ Поставлено в очередь LZT: *${r.count}* аккаунтов`
      : `🚀 *Поднятие*\n\n❌ LZT вернул ошибку: ${esc(r.error)}`);
  }
  if (data.startsWith("ab_c_")) return showAbCountry(chatId, mid, id, data.slice(5));
  if (data.startsWith("ab_q_")) {
    const st = userState.get(id);
    if (!st || st.action !== "ab") return show(chatId, mid, "⚠️ Сначала выбери страну в меню автоподнятия.");
    const v = data.slice(5);
    if (v === "custom") {
      userState.set(id, { action: "ab_custom", country: st.country });
      return show(chatId, mid, `✏️ Сколько аккаунтов (${st.country}) поднимать? Напиши число, например: \`7\``);
    }
    st.qty = v === "all" ? null : parseInt(v, 10);
    return askAbInterval(chatId, mid, id);
  }
  if (data.startsWith("ab_h_")) return applyAb(chatId, mid, id, parseInt(data.slice(5), 10));
  if (data === "ab_reset") {
    const b = (await query(`SELECT count(*)::int AS c FROM lzt_my_listings WHERE status = 'active' AND auto_bump_period > 0`)).rows[0].c;
    const mins = Math.ceil(b / 28);
    return show(chatId, mid,
      `🗑 *Сбросить автоподнятие*\n\nБудет отключено у *${b}* аккаунтов, слоты освободятся.\n⏱ LZT разрешает отключать ~30 в минуту, примерно *${mins} мин*.\n\nПодтвердить?`,
      kb([[{ text: "✅ Да, сбросить", callback_data: "ab_reset_go" }, { text: "❌ Отмена", callback_data: "cancel" }]]));
  }
  if (data === "ab_reset_go") return resetAutoBumps(chatId, mid);

  // Автозакреп
  if (data === "as_menu") return showAsMenu(chatId, mid);
  if (data.startsWith("as_c_")) return showAsCountry(chatId, mid, id, data.slice(5));
  if (data.startsWith("as_q_")) {
    const st = userState.get(id);
    if (!st || st.action !== "as") return show(chatId, mid, "⚠️ Сначала выбери страну в меню автозакрепа.");
    const v = data.slice(5);
    if (v === "custom") {
      userState.set(id, { action: "as_custom", country: st.country });
      return show(chatId, mid, `✏️ Сколько аккаунтов (${st.country}) закрепить? Напиши число, например: \`7\``);
    }
    userState.delete(id);
    return applyAs(chatId, mid, st.country, v === "all" ? null : parseInt(v, 10));
  }
  if (data === "as_rc") {
    const st = userState.get(id);
    if (!st || st.action !== "as") return show(chatId, mid, "⚠️ Сначала выбери страну в меню автозакрепа.");
    userState.delete(id);
    return resetSticky(chatId, mid, st.country);
  }
  if (data === "as_ra") return resetSticky(chatId, mid, null);

  // Снизить цену
  if (data === "pr_menu") return showPrMenu(chatId, mid);
  if (data.startsWith("pr_c_")) {
    const country = data.slice(5);
    userState.set(id, { action: "pr_pool", country });
    return showPrCountry(chatId, mid, country);
  }
  if (data.startsWith("pr_p_")) {
    const st = userState.get(id);
    if (!st || st.action !== "pr_pool") return show(chatId, mid, "⚠️ Сначала выбери страну в меню.");
    const pool = data.slice(5);
    userState.set(id, { action: "pr_price", country: st.country, pool });
    return show(chatId, mid, `💸 Введи новую цену в *USD* для ${flag(st.country)} *${st.country}* (${POOL_NAME[pool]}):\n\nНапример: \`0.45\``);
  }

  // Авто-снижение
  if (data === "au_menu") return showAuMenu(chatId, mid);
  if (data.startsWith("au_s_")) return auSelect(chatId, mid, id, data.slice(5));
  if (data.startsWith("au_set_")) {
    const country = data.slice(7);
    userState.set(id, { action: "au_price", country });
    return show(chatId, mid, `🤖 Введи новую нижнюю цену для ${flag(country)} *${country}* в USD:\n\nНапример: \`0.45\``);
  }
  if (data.startsWith("au_off_")) {
    const country = data.slice(7);
    const settings = await getAutoUndercutSettings();
    settings.delete(country);
    await saveAutoUndercutSettings(settings);
    await query(`DELETE FROM lzt_settings WHERE key = $1`, ["act::" + country]);
    return show(chatId, mid, `❌ Авто-снижение для ${flag(country)} ${country} выключено.`);
  }
  if (data === "au_reset") {
    const settings = await getAutoUndercutSettings();
    const n = settings.size;
    await saveAutoUndercutSettings(new Map());
    await query(`DELETE FROM lzt_settings WHERE key LIKE 'act::%'`);
    return show(chatId, mid, `🗑 *Авто-снижение сброшено*\n\nВыключено стран: *${n}*. Текущие цены на аккаунтах остались как есть.`);
  }
}

bot.on("callback_query", (q) => {
  handleCallback(q).catch(err => onHandlerError(err, q.message?.chat?.id ?? q.from?.id));
});


// ─── Монитор (каждые 5 минут) ─────────────────────────────────────────────────

let _monitorRunning = false;

// Объявление считается ушедшим, только если его нет в выдаче API SOLD_CONFIRM_RUNS проверок подряд.
// Пустой ответ API (0 объявлений) похож на сбой — верим ему только после EMPTY_CONFIRM_RUNS проверок подряд.
// Продано или нет — определяется по списку «оплаченных» аккаунтов LZT (lzt_sales), а не по догадке.
const SOLD_CONFIRM_RUNS = 2;
const EMPTY_CONFIRM_RUNS = 3;
const _missCounts = new Map();
let _emptyRuns = 0;
let _searchErrAt = 0;
let _currencyWarned = false;

async function runMonitor(manual = false) {
  if (!LZT_TOKEN) return null;
  if (_monitorRunning) { console.warn("Monitor already running, skipping"); return null; }
  _monitorRunning = true;
  try {
    const activeBefore = (await query(
      `SELECT item_id, title, country, spam_type, item_origin, auto_bump_period FROM lzt_my_listings WHERE status = 'active'`
    )).rows;

    let myItems;
    try {
      myItems = await fetchMyListings();
    } catch (err) {
      console.error("fetchMyListings failed:", err);
      if (manual) throw err;
      return null;
    }
    console.log(`Fetched ${myItems.length} listings`);
    _listingsCache = myItems;

    // Бот считает цены в USD — предупреждаем один раз, если в профиле LZT другая валюта
    const cur = String(myItems[0]?.price_currency ?? "").toLowerCase();
    if (cur && cur !== "usd" && !_currencyWarned) {
      _currencyWarned = true;
      await notify(`⚠️ Валюта цен в твоём профиле LZT: *${cur.toUpperCase()}*, а бот считает в USD. Поставь USD в настройках Market, иначе цены будут неверными.`, { parse_mode: "Markdown" });
    }

    await syncListings(myItems);

    // Продажи (точные данные LZT)
    try {
      const added = await syncSales();
      if (added > 0) console.log(`Sales synced: +${added}`);
    } catch (err) {
      console.warn("syncSales failed:", err.message);
    }

    // ─── Что ушло из выдачи ──────────────────────────────────────────────────
    const presentIds = new Set(myItems.map(i => String(i.item_id)));
    const vanished = activeBefore.filter(r => !presentIds.has(String(r.item_id)));
    if (myItems.length === 0 && activeBefore.length > 0) _emptyRuns++; else _emptyRuns = 0;
    const apiLooksBroken = myItems.length === 0 && activeBefore.length > 0 && _emptyRuns < EMPTY_CONFIRM_RUNS;

    const vanishedIds = new Set(vanished.map(r => String(r.item_id)));
    for (const k of [..._missCounts.keys()]) if (!vanishedIds.has(k)) _missCounts.delete(k);

    const gone = [];
    if (apiLooksBroken) {
      console.warn(`API вернул 0 объявлений (${_emptyRuns}/${EMPTY_CONFIRM_RUNS}) — пропускаю определение ушедших`);
    } else {
      for (const r of vanished) {
        const id = String(r.item_id);
        const n = (_missCounts.get(id) ?? 0) + 1;
        if (n >= SOLD_CONFIRM_RUNS) { _missCounts.delete(id); gone.push(r); }
        else _missCounts.set(id, n);
      }
    }

    if (gone.length > 0) {
      const goneIds = gone.map(r => String(r.item_id));
      const soldSet = new Set((await query(`SELECT DISTINCT item_id FROM lzt_sales WHERE item_id = ANY($1::text[])`, [goneIds])).rows.map(r => String(r.item_id)));
      for (const id of goneIds) {
        await query(`UPDATE lzt_my_listings SET status = $1, updated_at = NOW() WHERE item_id = $2`, [soldSet.has(id) ? "sold" : "gone", id]);
      }
    }

    // ─── Авто-замена закрепа: освободившееся место занимает аккаунт той же страны ───
    for (const r of gone) {
      try {
        const id = String(r.item_id);
        const was = await query(`SELECT 1 FROM lzt_auto_sticky WHERE item_id = $1`, [id]);
        if (was.rows.length === 0) continue;
        await query(`DELETE FROM lzt_auto_sticky WHERE item_id = $1`, [id]);

        const cur = (await query(`SELECT item_id FROM lzt_auto_sticky`)).rows.map(x => String(x.item_id));
        const cand = await query(
          `SELECT item_id, title FROM lzt_my_listings
           WHERE ${CLEAN_AUTOREG} AND country = $1 ${cur.length ? "AND item_id <> ALL($2::text[])" : ""}
           ORDER BY price_usd ASC LIMIT 1`,
          cur.length ? [r.country, cur] : [r.country]
        );
        if (cand.rows.length > 0) {
          const rep = cand.rows[0];
          await query(`INSERT INTO lzt_auto_sticky (item_id, title) VALUES ($1,$2) ON CONFLICT (item_id) DO NOTHING`, [rep.item_id, rep.title]);
          const res = await bulkStick([String(rep.item_id)], true);
          await notify(
            `🔁 *Авто-замена закрепа* ${flag(r.country)} ${r.country}\n\nУшло: «${esc(r.title || id)}»\nНовый закреп: «${esc(rep.title || rep.item_id)}»` +
            (res.ok ? "" : `\n⚠️ Ошибка закрепления: ${esc(res.error)}`),
            { parse_mode: "Markdown" }
          );
        } else {
          await notify(`⚠️ Закреп освободился (${flag(r.country)} ${r.country}), но подходящих аккаунтов для замены нет.`);
        }
      } catch (err) {
        console.error(`Sticky replacement failed for ${r.item_id}:`, err);
      }
    }

    // ─── Перенос слота автоподнятия ───────────────────────────────────────────
    for (const r of gone) {
      try {
        const hours = Number(r.auto_bump_period ?? 0);
        if (hours <= 0) continue;
        const cand = await query(
          `SELECT item_id, title FROM lzt_my_listings
           WHERE status = 'active' AND item_id <> $1 AND (auto_bump_period IS NULL OR auto_bump_period = 0)
           ORDER BY (country = $2) DESC, (item_origin = 'autoreg') DESC, price_usd DESC LIMIT 1`,
          [String(r.item_id), r.country]
        );
        if (cand.rows.length === 0) {
          await notify(`⚠️ Слот автоподнятия освободился (${flag(r.country)} ${r.country}), но аккаунтов для переноса нет.`);
          continue;
        }
        const rep = cand.rows[0];
        const res = await bulkAutoBump([String(rep.item_id)], hours);
        if (res.ok) await query(`UPDATE lzt_my_listings SET auto_bump_period = $1 WHERE item_id = $2`, [hours, String(rep.item_id)]);
        await notify(
          `🚀🔁 *Автоподнятие перенесено*\n\nУшло: «${esc(r.title || r.item_id)}» (каждые ${hours} ч)\nНовый слот: «${esc(rep.title || rep.item_id)}»` +
          (res.ok ? "" : `\n⚠️ Ошибка: ${esc(res.error)}`),
          { parse_mode: "Markdown" }
        );
      } catch (err) {
        console.error(`Auto-bump transfer failed for ${r.item_id}:`, err);
      }
    }

    // ─── Поддержка автозакрепа: закрепляем то, что не закреплено (одним запросом) ───
    try {
      const tracked = (await query(`SELECT item_id FROM lzt_auto_sticky`)).rows.map(r => String(r.item_id));
      const byId = new Map(myItems.map(i => [String(i.item_id), i]));
      const toStick = tracked.filter(id => {
        const it = byId.get(id);
        if (!it) return false;
        const f = it.is_sticky;
        return f === undefined || f === null ? true : !f;
      });
      if (toStick.length > 0) {
        const res = await bulkStick(toStick, true);
        console.log(`Auto-sticky: ${toStick.length} шт, ${res.ok ? "ok" : res.error}`);
      }
    } catch (err) {
      console.error("Auto-sticky failed:", err);
    }

    // ─── Авто-снижение цены ───────────────────────────────────────────────────
    // Мои: авторег без спама. Конкуренты: авторег, без спама, без пароля, без спам-блока по гео (фильтры на стороне LZT).
    const settings = await getAutoUndercutSettings();
    const own = buildOwn(myItems);
    for (const [country, targetStr] of settings) {
      try {
        const target = parseFloat(targetStr);
        if (!(target > 0)) continue;
        const mine = myItems.filter(i =>
          (i.item_origin ?? "autoreg") === "autoreg" &&
          (i.telegram_country ?? "??") === country &&
          !hasSpam(getSpamType(i))
        );
        if (mine.length === 0) continue;

        const comp = await fetchCheapestCompetitor(country, own);
        if (!comp) continue;
        const compPrice = Number(comp.price ?? 0);
        if (!(compPrice > 0)) continue;

        const desired = Math.max(target, Math.round((compPrice - 0.01) * 100) / 100);
        const toChange = mine.filter(i => Math.abs(Number(i.price ?? 0) - desired) >= 0.005);
        if (toChange.length === 0) continue;

        const desiredStr = desired.toFixed(2);
        const res = await bulkPrice(toChange.map(i => String(i.item_id)), desiredStr);
        if (!res.ok) {
          console.warn(`Undercut ${country}: ${res.error}`);
          continue;
        }
        const lowered = Math.min(...toChange.map(i => Number(i.price ?? 0))) > desired || toChange.every(i => Number(i.price ?? 0) > desired);
        for (const i of toChange) i.price = desired; // в БД попадёт при следующей синхронизации (и в историю цен)

        const actionKey = `set::${desiredStr}`;
        if ((await getSetting("act::" + country)) !== actionKey) {
          await setSetting("act::" + country, actionKey);
          await notify(
            `${lowered ? "📉" : "📈"} *Авто-снижение* ${flag(country)} ${country}\n\n` +
            `👤 Самый дешёвый конкурент: *${usd(compPrice)}*\n💸 Моя цена: *${usd(desired)}* (${toChange.length} шт)`,
            { parse_mode: "Markdown" }
          );
        }
      } catch (err) {
        console.warn(`Undercut failed for ${country}:`, err.message);
        if (Date.now() - _searchErrAt > 3_600_000) {
          _searchErrAt = Date.now();
          await notify(`⚠️ Авто-снижение ${country}: не удалось получить цены конкурентов (${err.message.slice(0, 200)}).`);
        }
      }
    }

    console.log(`Monitor done. myItems=${myItems.length}`);
    return { total: myItems.length };
  } finally {
    _monitorRunning = false;
  }
}

// ─── Старт ────────────────────────────────────────────────────────────────────

async function start() {
  await initDb();
  setTimeout(async () => {
    try { await runMonitor(); } catch (err) { console.error("Initial monitor failed:", err); }
  }, 8_000);
  setInterval(async () => {
    try { await runMonitor(); } catch (err) { console.error("Periodic monitor failed:", err); }
  }, 5 * 60 * 1000);
  console.log("✅ Monitor started (every 5 min)");
}

start().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
