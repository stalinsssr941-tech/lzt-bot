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
  console.log("✅ DB ready");
}

// ─── LZT API ──────────────────────────────────────────────────────────────────

const REQUEST_TIMEOUT_MS = 30_000;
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

// Единый запрос к LZT: таймаут + повтор при 429 (учитывает retry-after) для GET и для записи.
async function lztFetch(method, path, { params, body } = {}) {
  const url = new URL(LZT_BASE + path);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const headers = { Authorization: `Bearer ${LZT_TOKEN}` };
  let payload;
  if (body) {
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

// Запросы на запись: НЕ бросают исключение на HTTP-ошибках, а возвращают объект с errors,
// чтобы вызывающий код не принял ошибку за успех.
async function lztWrite(method, path, body) {
  const { ok, status, data } = await lztFetch(method, path, { body });
  if (!ok && !errText(data)) return { errors: [`HTTP ${status}`] };
  return data ?? {};
}

const lztPost = (path, body = {}) => lztWrite("POST", path, body);
const lztPut = (path, body = {}) => lztWrite("PUT", path, body);
const lztDelete = (path) => lztWrite("DELETE", path);

async function bumpItem(itemId) {
  return apiResult(await lztPost(`/${itemId}/bump`));
}

async function stickyItem(itemId, stick) {
  const data = stick ? await lztPost(`/${itemId}/stick`) : await lztDelete(`/${itemId}/stick`);
  const r = apiResult(data);
  if (!r.ok) console.warn(`stickyItem ${itemId} stick=${stick}: ${r.error}`);
  return r;
}

async function autoBumpItem(itemId, hours) {
  return apiResult(await lztPost(`/${itemId}/auto-bump`, { hour: hours }));
}

async function autoBumpDisable(itemId) {
  return apiResult(await lztDelete(`/${itemId}/auto-bump`));
}

async function setPriceItem(itemId, priceUsd) {
  return apiResult(await lztPut(`/${itemId}/edit`, { price: priceUsd, currency: "usd" }));
}

// Меняет цену и сразу обновляет локальный объект, чтобы мониторинг в этом же проходе видел новую цену.
async function setPriceTracked(item, priceStr) {
  const r = await setPriceItem(String(item.item_id), priceStr);
  if (r.ok) item.price = parseFloat(priceStr);
  return r;
}

// Свои объявления нужно исключать из поиска «конкурентов» (иначе самое дешёвое на рынке — это ты сам).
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

// ─── User State ───────────────────────────────────────────────────────────────

const userState = new Map();

// Состояние для меню авто-закрепа (страна → кол-во). Бот однопользовательский, поэтому простые переменные.
let _autoStickyCountriesList = [];
let _pendingAutoStickyCountry = null;

// Зафиксированные ценовые группы (tier) активных объявлений: item_id -> ключ группы
async function getTierMap() {
  const rows = await query(`SELECT item_id, tier FROM lzt_my_listings WHERE status = 'active' AND tier IS NOT NULL`);
  return new Map(rows.rows.map(r => [String(r.item_id), r.tier]));
}

// ─── Listings cache ───────────────────────────────────────────────────────────

let _listingsCache = null;
let _listingsCacheTs = 0;
const CACHE_TTL = 60_000;

async function fetchMyListingsCached() {
  if (_listingsCache && Date.now() - _listingsCacheTs < CACHE_TTL) return _listingsCache;
  _listingsCache = await fetchMyListings();
  _listingsCacheTs = Date.now();
  return _listingsCache;
}

function invalidateCache() { _listingsCache = null; }

// ─── Settings: авто-снижение ──────────────────────────────────────────────────

async function getAutoUndercutSettings() {
  const row = await query(`SELECT value FROM lzt_settings WHERE key = 'auto_undercut'`);
  if (row.rows.length === 0) return new Map();
  try {
    const obj = JSON.parse(row.rows[0].value);
    return new Map(Object.entries(obj));
  } catch { return new Map(); }
}

async function saveAutoUndercutSettings(settings) {
  const val = JSON.stringify(Object.fromEntries(settings));
  await query(
    `INSERT INTO lzt_settings (key, value) VALUES ('auto_undercut', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [val]
  );
}

async function getLastAction(gkey) {
  const row = await query(`SELECT value FROM lzt_settings WHERE key = $1`, ["act::" + gkey]);
  return row.rows.length > 0 ? row.rows[0].value : null;
}

async function setLastAction(gkey, action) {
  await query(
    `INSERT INTO lzt_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    ["act::" + gkey, action]
  );
}

// ─── Batch runner ─────────────────────────────────────────────────────────────

async function runInBatches(items, fn, onProgress, concurrency = 5) {
  let ok = 0, fail = 0, firstError, limitHit = false;
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(item =>
      Promise.resolve().then(() => fn(item)).catch(err => ({ ok: false, error: String(err?.message ?? err) }))
    ));
    for (const res of results) {
      if (res.ok) ok++;
      else {
        fail++;
        if (!firstError && res.error) firstError = res.error;
        if (res.error && String(res.error).includes("Лимит")) limitHit = true;
      }
    }
    if (onProgress) onProgress(Math.min(i + concurrency, items.length), items.length);
    if (i + concurrency < items.length) await sleep(250);
  }
  return { ok, fail, firstError, limitHit };
}

// ─── Fetch listings ───────────────────────────────────────────────────────────

async function fetchMyListings() {
  const all = [];
  let page = 1;
  while (true) {
    const data = await lztGet("/user/items", { page });
    const items = data.items ?? [];
    all.push(...items);
    console.log(`fetchMyListings page=${page} fetched=${items.length}`);
    if (!data.hasNextPage || items.length === 0) break;
    page++;
    await new Promise(r => setTimeout(r, 400));
  }
  return all;
}

async function fetchCheapestMarketCompetitor(country, spamType, own) {
  let pagesWithoutMatch = 0;
  for (let page = 1; page <= 15; page++) {
    const data = await lztGet("/telegram", { item_origin: "autoreg", orderBy: "price_to_up", page });
    const items = data.items ?? [];
    if (items.length === 0) break;
    const match = items.find(i =>
      !isOwnItem(i, own) &&
      i.telegram_country === country &&
      i.item_origin === "autoreg" &&
      getSpamType(i) === spamType
    );
    if (match) return match;
    pagesWithoutMatch++;
    if (pagesWithoutMatch >= 5 || !data.hasNextPage) break;
    await new Promise(r => setTimeout(r, 250));
  }
  return null;
}

async function fetchCompetitorsByGroup(country, spamType, maxPriceRub, own) {
  const result = [];
  let page = 1;
  let pagesWithoutMatch = 0;
  while (true) {
    const data = await lztGet("/telegram", { item_origin: "autoreg", orderBy: "price_to_up", page });
    const items = data.items ?? [];
    if (items.length === 0) break;
    let foundAny = false;
    let allCheaper = true;
    for (const item of items) {
      if (isOwnItem(item, own)) continue;
      if (item.telegram_country !== country) continue;
      if (item.item_origin !== "autoreg") continue;
      if (getSpamType(item) !== spamType) continue;
      if (item.rub_price < maxPriceRub) {
        result.push(item);
        foundAny = true;
      } else {
        allCheaper = false;
      }
    }
    if (!foundAny) {
      pagesWithoutMatch++;
      if (pagesWithoutMatch >= 5) break;
    } else {
      pagesWithoutMatch = 0;
    }
    if (!allCheaper || !data.hasNextPage) break;
    page++;
    await new Promise(r => setTimeout(r, 300));
  }
  return result;
}

// ─── BOT ──────────────────────────────────────────────────────────────────────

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

function mainKeyboard() {
  return {
    keyboard: [
      [{ text: "📋 Мои объявления" }, { text: "📊 Конкуренты дешевле" }],
      [{ text: "🔄 Проверить сейчас" }, { text: "📈 История изменений" }],
      [{ text: "💰 Прибыль за 10 дней" }, { text: "⚙️ Управление объявлениями" }],
    ],
    resize_keyboard: true,
  };
}

function manageKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🚀 Поднять ВСЕ объявления", callback_data: "bump_all" }],
      [
        { text: "📌 Закрепить по стране", callback_data: "sticky_menu" },
        { text: "📌❌ Открепить по стране", callback_data: "unsticky_menu" },
      ],
      [{ text: "📍 Авто-закреп позиций", callback_data: "auto_sticky_menu" }],
      [{ text: "💸 Снизить цену по стране", callback_data: "price_menu" }],
      [{ text: "🤖 Авто-снижение цены", callback_data: "auto_undercut_menu" }],
    ],
  };
}

// ─── Обработчик сообщений ─────────────────────────────────────────────────────

const MENU_BUTTONS = [
  "📋 Мои объявления", "📊 Конкуренты дешевле", "🔄 Проверить сейчас",
  "📈 История изменений", "💰 Прибыль за 10 дней", "⚙️ Управление объявлениями",
];

async function handleMessage(msg) {
  const id = msg.from?.id;
  const text = msg.text;
  if (!id || id !== ADMIN_ID) return;
  if (!text) return;

  let state = userState.get(id);
  // Команда или кнопка меню во время ожидания ввода цены — отменяет ожидание, а не «залипает».
  if (state && (text.startsWith("/") || MENU_BUTTONS.includes(text))) {
    userState.delete(id);
    state = undefined;
  }

  if (state?.action === "set_price" && state.country) {
    const price = parseFloat(text.trim().replace(",", "."));
    if (isNaN(price) || price <= 0) {
      await bot.sendMessage(id, "❌ Введи корректную цену, например: *0.90*", { parse_mode: "Markdown" });
      return;
    }
    userState.delete(id);
    await cmdSetPriceForCountry(id, state.country, price.toFixed(2));
    return;
  }

  if (state?.action === "set_auto_undercut_price" && state.groupKey) {
    const price = parseFloat(text.trim().replace(",", "."));
    if (isNaN(price) || price <= 0) {
      await bot.sendMessage(id, "❌ Введи корректную цену, например: *0.45*", { parse_mode: "Markdown" });
      return;
    }
    userState.delete(id);
    const settings = await getAutoUndercutSettings();
    settings.set(state.groupKey, price.toFixed(2));
    await saveAutoUndercutSettings(settings);
    await bot.sendMessage(id,
      `✅ *Авто-снижение включено*\n\n📌 ${groupLabel(state.groupKey)}\n💸 Целевая цена: *$${price.toFixed(2)}*`,
      { parse_mode: "Markdown", reply_markup: manageKeyboard() }
    );
    return;
  }

  if (text === "/start") {
    await bot.sendMessage(id,
      `👋 *LZT Monitor* — твой авто-аналитик\n\n` +
      `Слежу за конкурентами *только по авторег* объявлениям.\n\n` +
      `Проверка каждые *5 минут* автоматически.\n\n` +
      `${LZT_TOKEN ? "✅ API подключён" : "⚠️ LZT_TOKEN не найден"}`,
      { parse_mode: "Markdown", reply_markup: mainKeyboard() }
    );
  } else if (text === "📋 Мои объявления") {
    const m = await bot.sendMessage(id, "⏳ Загружаю...");
    await cmdMyListings(id, m.message_id);
  } else if (text === "📊 Конкуренты дешевле") {
    const m = await bot.sendMessage(id, "⏳ Загружаю...");
    await cmdCompetitors(id, m.message_id);
  } else if (text === "🔄 Проверить сейчас") {
    const m = await bot.sendMessage(id, "🔄 Запускаю проверку...");
    const result = await runMonitor(true);
    const summary = result
      ? Object.entries(result.groups)
          .map(([g, v]) => `  📌 *${groupLabel(g)}* — ${v.count} шт @ ${v.minRub}₽`)
          .join("\n")
      : "";
    await bot.editMessageText(
      `✅ *Проверка завершена*\n\n📦 Авторег: *${result?.total ?? "?"}*\n\n${summary}\n\n⏱ Следующая: ~5 мин`,
      { chat_id: id, message_id: m.message_id, parse_mode: "Markdown" }
    ).catch(() => {});
    await bot.sendMessage(id, "Готово 👆", { reply_markup: mainKeyboard() });
  } else if (text === "📈 История изменений") {
    const m = await bot.sendMessage(id, "⏳ Загружаю...");
    await cmdHistory(id, m.message_id);
  } else if (text === "💰 Прибыль за 10 дней") {
    const m = await bot.sendMessage(id, "⏳ Загружаю...");
    await cmdWeeklyRevenue(id, m.message_id);
  } else if (text === "⚙️ Управление объявлениями") {
    await bot.sendMessage(id,
      `⚙️ *Управление объявлениями*\n\nВыбери действие:`,
      { parse_mode: "Markdown", reply_markup: manageKeyboard() }
    );
  }
}

bot.on("message", (msg) => {
  handleMessage(msg).catch(err => onHandlerError(err, msg.chat?.id ?? msg.from?.id));
});

// ─── Callback Query ───────────────────────────────────────────────────────────

async function handleCallback(query_cb) {
  const id = query_cb.from?.id;
  if (!id || id !== ADMIN_ID) return;
  await bot.answerCallbackQuery(query_cb.id).catch(() => {});

  const data = query_cb.data ?? "";
  const chatId = query_cb.message?.chat.id ?? id;

  if (data === "noop") return;

  if (data === "bump_all") {
    const loadMsg = await bot.sendMessage(chatId, "⏳ Считаю объявления...");
    const items = await fetchMyListingsCached();
    await bot.editMessageText(
      `🚀 *Поднятие объявлений*\n\nБудет поднято: *${items.length} объявлений*\n\nПодтвердить?`,
      { chat_id: chatId, message_id: loadMsg.message_id, parse_mode: "Markdown",
        reply_markup: { inline_keyboard: [[
          { text: "✅ Да, поднять", callback_data: "bump_all_go" },
          { text: "❌ Отмена", callback_data: "cancel_action" },
        ]] } }
    );

  } else if (data === "bump_all_go") {
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: query_cb.message?.message_id });
    await cmdBumpAll(chatId, query_cb.message?.message_id);

  } else if (data === "cancel_action") {
    await bot.editMessageText("❌ Отменено.", { chat_id: chatId, message_id: query_cb.message?.message_id });

  } else if (data === "sticky_menu" || data === "unsticky_menu") {
    const isStick = data === "sticky_menu";
    const loadMsg = await bot.sendMessage(chatId, "⏳ Загружаю объявления...");
    const items = await fetchMyListingsCached();
    const countries = [...new Set(items.map(i => i.telegram_country).filter(Boolean))];
    const countByCountry = {};
    items.forEach(i => { if (i.telegram_country) countByCountry[i.telegram_country] = (countByCountry[i.telegram_country] || 0) + 1; });

    const buttons = countries.map(c => [{
      text: `🌍 ${c} (${countByCountry[c]} шт)`,
      callback_data: `${isStick ? "stick" : "unstick"}_${c}`,
    }]);
    buttons.push([{ text: `🌐 Все страны (${items.length} шт)`, callback_data: `${isStick ? "stick" : "unstick"}_ALL` }]);

    await bot.editMessageText(
      isStick ? "📌 *Выбери страну для закрепления:*" : "📌❌ *Выбери страну для открепления:*",
      { chat_id: chatId, message_id: loadMsg.message_id, parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } }
    );

  } else if (data.startsWith("stick_") || data.startsWith("unstick_")) {
    const isStick = data.startsWith("stick_");
    const country = data.replace(/^(un)?stick_/, "");
    const items = await fetchMyListingsCached();
    const filtered = country === "ALL" ? items : items.filter(i => i.telegram_country === country);
    const label = country === "ALL" ? "все страны" : `🌍 ${country}`;
    const action = isStick ? "закреплено" : "откреплено";
    const icon = isStick ? "📌" : "📌❌";
    await bot.sendMessage(chatId,
      `${icon} *Подтверждение*\n\nБудет ${action}: *${filtered.length} объявлений* (${label})\n\nПродолжить?`,
      { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[
        { text: "✅ Да", callback_data: `${isStick ? "stick_go" : "unstick_go"}_${country}` },
        { text: "❌ Отмена", callback_data: "cancel_action" },
      ]] } }
    );

  } else if (data.startsWith("stick_go_") || data.startsWith("unstick_go_")) {
    const isStick = data.startsWith("stick_go_");
    const country = data.replace(/^(un)?stick_go_/, "");
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: query_cb.message?.message_id });
    await cmdStickyForCountry(chatId, country, isStick);

  } else if (data === "auto_sticky_menu") {
    await showAutoStickyMenu(chatId);

  } else if (data.startsWith("astick_country_")) {
    const idx = parseInt(data.replace("astick_country_", ""), 10);
    const country = _autoStickyCountriesList[idx];
    if (!country) {
      await bot.sendMessage(chatId, "⚠️ Список устарел, открой меню авто-закрепа заново.");
    } else {
      _pendingAutoStickyCountry = country;
      await showAutoStickyCountryMenu(chatId, country, query_cb.message?.message_id);
    }

  } else if (data === "astick_back") {
    await showAutoStickyMenu(chatId, query_cb.message?.message_id);

  } else if (data.startsWith("astick_qty_")) {
    const qtyRaw = data.replace("astick_qty_", "");
    const country = _pendingAutoStickyCountry;
    if (!country) {
      await bot.sendMessage(chatId, "⚠️ Сначала выбери страну через меню авто-закрепа.");
    } else {
      const qty = qtyRaw === "all" ? null : parseInt(qtyRaw, 10);
      await applyAutoStickyQuantity(chatId, country, qty, query_cb.message?.message_id);
    }

  } else if (data === "astick_clear_all") {
    const stickyRows = (await query(`SELECT item_id FROM lzt_auto_sticky`)).rows;
    await query(`DELETE FROM lzt_auto_sticky`);
    if (stickyRows.length > 0) {
      await runInBatches(stickyRows, (r) => stickyItem(String(r.item_id), false));
      invalidateCache();
    }
    await showAutoStickyMenu(chatId, query_cb.message?.message_id);

  } else if (data === "price_menu") {
    const loadMsg = await bot.sendMessage(chatId, "⏳ Загружаю объявления...");
    const items = await fetchMyListingsCached();
    const countries = [...new Set(items.map(i => i.telegram_country).filter(Boolean))];
    const byCountry = {};
    items.forEach(i => {
      const c = i.telegram_country;
      if (!c) return;
      if (!byCountry[c]) byCountry[c] = { min: i.price, count: 0 };
      if (i.price < byCountry[c].min) byCountry[c].min = i.price;
      byCountry[c].count++;
    });
    const buttons = countries.map(c => [{
      text: `🌍 ${c} — ${byCountry[c].count} шт @ $${Number(byCountry[c].min).toFixed(2)}`,
      callback_data: `price_country_${c}`,
    }]);
    await bot.editMessageText("💸 *Выбери страну для смены цены:*",
      { chat_id: chatId, message_id: loadMsg.message_id, parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } }
    );

  } else if (data.startsWith("price_country_")) {
    const country = data.replace("price_country_", "");
    const items = await fetchMyListingsCached();
    const filtered = items.filter(i => i.telegram_country === country);
    userState.set(id, { action: "set_price", country });
    await bot.sendMessage(chatId,
      `💸 Введи новую цену в *USD* для *${country}* (${filtered.length} объявлений):\n\nНапример: \`0.90\``,
      { parse_mode: "Markdown" }
    );

  } else if (data === "auto_undercut_menu") {
    await showAutoUndercutMenu(chatId);

  } else if (data.startsWith("au_select_")) {
    const gkey = data.replace("au_select_", "");
    const settings = await getAutoUndercutSettings();
    const target = settings.get(gkey);
    if (target) {
      await bot.sendMessage(chatId,
        `🤖 *Авто-снижение*\n📌 ${groupLabel(gkey)}\n\nЦелевая цена: *$${target}*\n\nЧто сделать?`,
        { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[
          { text: "✏️ Изменить цену", callback_data: `au_set_${gkey}` },
          { text: "❌ Выключить", callback_data: `au_off_${gkey}` },
        ]] } }
      );
    } else {
      userState.set(id, { action: "set_auto_undercut_price", groupKey: gkey });
      await bot.sendMessage(chatId,
        `🤖 *Авто-снижение*\n📌 ${groupLabel(gkey)}\n\nДо какой цены (USD) снижать?\n\nНапример: \`0.45\``,
        { parse_mode: "Markdown" }
      );
    }

  } else if (data.startsWith("au_set_")) {
    const gkey = data.replace("au_set_", "");
    userState.set(id, { action: "set_auto_undercut_price", groupKey: gkey });
    await bot.sendMessage(chatId,
      `🤖 Введи новую целевую цену для *${groupLabel(gkey)}* в USD:\n\nНапример: \`0.45\``,
      { parse_mode: "Markdown" }
    );

  } else if (data.startsWith("au_off_")) {
    const gkey = data.replace("au_off_", "");
    const settings = await getAutoUndercutSettings();
    settings.delete(gkey);
    await saveAutoUndercutSettings(settings);
    await query(`DELETE FROM lzt_settings WHERE key = $1`, ["act::" + gkey]).catch(() => {});
    await bot.editMessageText("❌ Авто-снижение выключено",
      { chat_id: chatId, message_id: query_cb.message?.message_id, parse_mode: "Markdown" }
    ).catch(() => {});
  }
}

bot.on("callback_query", (q) => {
  handleCallback(q).catch(err => onHandlerError(err, q.message?.chat?.id ?? q.from?.id));
});

// ─── Меню авто-закрепа ────────────────────────────────────────────────────────

async function showAutoStickyMenu(chatId, editMsgId) {
  const countryRows = await query(`
    SELECT country, count(*) as cnt
    FROM lzt_my_listings
    WHERE status = 'active' AND spam_type = 'clean'
    GROUP BY country ORDER BY cnt DESC
  `);
  const stickyCount = await query(`SELECT count(*) as cnt FROM lzt_auto_sticky`);

  _autoStickyCountriesList = countryRows.rows.map(r => r.country);

  const buttons = countryRows.rows.map((r, idx) => [{
    text: `🌍 ${r.country} (${r.cnt} шт без спама)`,
    callback_data: `astick_country_${idx}`,
  }]);

  if (buttons.length === 0) {
    buttons.push([{ text: "📭 Нет активных объявлений без спама", callback_data: "noop" }]);
  }
  if (Number(stickyCount.rows[0]?.cnt ?? 0) > 0) {
    buttons.push([{ text: "🗑 Убрать все авто-закрепы", callback_data: "astick_clear_all" }]);
  }

  const headerText =
    `📍 *Авто-закреп позиций*\n\n` +
    `Выбери страну — дальше можно закрепить 3, 5 или все объявления *без спам-блока* для неё.\n` +
    `Закреп поддерживается каждые 5 мин, а при продаже позиции бот сразу закрепляет другую.\n\n` +
    `Сейчас в авто-закрепе: *${stickyCount.rows[0]?.cnt ?? 0}* позиций`;

  if (editMsgId) {
    await bot.editMessageText(headerText, { chat_id: chatId, message_id: editMsgId, parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } }).catch(() => {});
  } else {
    await bot.sendMessage(chatId, headerText, { parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } });
  }
}

async function showAutoStickyCountryMenu(chatId, country, editMsgId) {
  const available = await query(
    `SELECT count(*) as cnt FROM lzt_my_listings WHERE status = 'active' AND spam_type = 'clean' AND country = $1`,
    [country]
  );
  const total = Number(available.rows[0]?.cnt ?? 0);

  const buttons = [
    [{ text: "📌 3 закрепа", callback_data: "astick_qty_3" }],
    [{ text: "📌 5 закрепов", callback_data: "astick_qty_5" }],
    [{ text: `📌 Все (${total})`, callback_data: "astick_qty_all" }],
    [{ text: "⬅️ Назад", callback_data: "astick_back" }],
  ];

  const text =
    `📍 *Авто-закреп: ${country}*\n\n` +
    `Доступно объявлений без спама: *${total}*\n\n` +
    `Сколько закрепить? (заменит текущий выбор по этой стране)`;

  if (editMsgId) {
    await bot.editMessageText(text, { chat_id: chatId, message_id: editMsgId, parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } }).catch(() => {});
  } else {
    await bot.sendMessage(chatId, text, { parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } });
  }
}

async function applyAutoStickyQuantity(chatId, country, qty, editMsgId) {
  // Текущие авто-закрепы этой страны
  const prevRows = (await query(
    `SELECT s.item_id, l.status
     FROM lzt_auto_sticky s JOIN lzt_my_listings l ON l.item_id = s.item_id
     WHERE l.country = $1`,
    [country]
  )).rows;
  const prevIds = prevRows.map(r => String(r.item_id));
  if (prevIds.length > 0) {
    await query(`DELETE FROM lzt_auto_sticky WHERE item_id = ANY($1::text[])`, [prevIds]);
  }

  const qtyNum = qty ? Math.max(1, Math.floor(Number(qty))) : null;
  const candidates = await query(
    `SELECT item_id, title FROM lzt_my_listings
     WHERE status = 'active' AND spam_type = 'clean' AND country = $1
     ORDER BY price_usd ASC
     ${qtyNum ? "LIMIT $2" : ""}`,
    qtyNum ? [country, qtyNum] : [country]
  );

  // Раньше закреплённые, но не попавшие в новый выбор — открепляем на сайте (только активные)
  const newIds = new Set(candidates.rows.map(r => String(r.item_id)));
  const toUnstick = prevRows
    .filter(r => r.status === "active" && !newIds.has(String(r.item_id)))
    .map(r => String(r.item_id));
  if (toUnstick.length > 0) {
    await runInBatches(toUnstick, (itemId) => stickyItem(itemId, false));
  }

  if (candidates.rows.length === 0) {
    invalidateCache();
    await bot.sendMessage(chatId, `📭 Нет объявлений без спама для ${country}.`);
    await showAutoStickyMenu(chatId, editMsgId);
    return;
  }

  for (const { item_id, title } of candidates.rows) {
    await query(
      `INSERT INTO lzt_auto_sticky (item_id, title) VALUES ($1, $2) ON CONFLICT (item_id) DO NOTHING`,
      [item_id, title]
    );
  }

  const { ok, fail } = await runInBatches(candidates.rows, (row) => stickyItem(String(row.item_id), true));
  invalidateCache();

  await bot.sendMessage(chatId,
    `✅ *Авто-закреп настроен*\n\n🌍 ${country}\n📌 Закреплено: *${ok}* из ${candidates.rows.length}${fail ? ` (ошибок: ${fail})` : ""}` +
    (toUnstick.length ? `\n📌❌ Откреплено лишних: ${toUnstick.length}` : ""),
    { parse_mode: "Markdown" }
  );
  await showAutoStickyMenu(chatId, editMsgId);
}

// ─── Меню авто-снижения ───────────────────────────────────────────────────────

async function showAutoUndercutMenu(chatId) {
  const settings = await getAutoUndercutSettings();
  const items = await fetchMyListingsCached();
  const tiers = await getTierMap();

  const groups = {};
  for (const item of items) {
    if (item.item_origin && item.item_origin !== "autoreg") continue;
    const country = item.telegram_country ?? "??";
    const st = getSpamType(item);
    const gk = tiers.get(String(item.item_id)) ?? groupKey(country, st, item.price ?? 0);
    if (!groups[gk]) groups[gk] = { count: 0 };
    groups[gk].count++;
  }

  const buttons = Object.entries(groups).map(([gk, v]) => {
    const target = settings.get(gk);
    const label = target ? `✅ ${groupLabel(gk)} → $${target}` : `❌ ${groupLabel(gk)} — выкл`;
    return [{ text: `${label} [${v.count} шт]`, callback_data: `au_select_${gk}` }];
  });

  const statusLines = Object.entries(groups).map(([gk]) => {
    const target = settings.get(gk);
    return target ? `  ✅ *${groupLabel(gk)}* → *$${target}*` : `  ❌ *${groupLabel(gk)}* — выкл`;
  }).join("\n");

  await bot.sendMessage(chatId,
    `🤖 *Авто-снижение цены*\n\n` +
    `Когда конкурент выставит дешевле — бот снижает твои цены до заданной.\n` +
    `Когда конкурент поднимает — бот поднимает до него −$0.01.\n\n` +
    `${statusLines || "  (нет авторег объявлений)"}\n\nНажми группу для настройки:`,
    { parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } }
  );
}

// ─── Команды управления ───────────────────────────────────────────────────────

async function cmdBumpAll(chatId, editMsgId) {
  const items = await fetchMyListingsCached();
  if (items.length === 0) { await bot.sendMessage(chatId, "📭 Нет активных объявлений."); return; }

  const bar = (done) => "▓".repeat(Math.round(done / items.length * 10)) + "░".repeat(10 - Math.round(done / items.length * 10));
  const progressText = (done) => `🚀 *Поднимаю объявления...*\n\n⏳ ${done} / ${items.length}\n[${bar(done)}]`;

  let progressMsgId;
  if (editMsgId) {
    await bot.editMessageText(progressText(0), { chat_id: chatId, message_id: editMsgId, parse_mode: "Markdown" });
    progressMsgId = editMsgId;
  } else {
    const m = await bot.sendMessage(chatId, progressText(0), { parse_mode: "Markdown" });
    progressMsgId = m.message_id;
  }

  let lastUpdate = 0;
  const { ok, fail, limitHit } = await runInBatches(
    items, (item) => bumpItem(String(item.item_id)),
    async (done) => {
      if (done - lastUpdate >= 40 || done === items.length) {
        lastUpdate = done;
        await bot.editMessageText(progressText(done), { chat_id: chatId, message_id: progressMsgId, parse_mode: "Markdown" }).catch(() => {});
      }
    },
  );
  invalidateCache();
  const text = limitHit
    ? `🚀 *Поднятие завершено*\n\n✅ Поднято: ${ok}\n⚠️ Лимит исчерпан`
    : `🚀 *Поднятие завершено*\n\n✅ Поднято: ${ok}\n❌ Ошибок: ${fail}`;
  await bot.editMessageText(text, { chat_id: chatId, message_id: progressMsgId, parse_mode: "Markdown" });
}

async function cmdStickyForCountry(chatId, country, stick) {
  const items = await fetchMyListingsCached();
  const filtered = country === "ALL" ? items : items.filter(i => i.telegram_country === country);
  if (filtered.length === 0) { await bot.sendMessage(chatId, `📭 Нет объявлений для ${country}.`); return; }

  const icon = stick ? "📌" : "📌❌";
  const verb = stick ? "Закрепляю" : "Открепляю";
  const bar = (done) => "▓".repeat(Math.round(done / filtered.length * 10)) + "░".repeat(10 - Math.round(done / filtered.length * 10));
  const progressText = (done) => `${icon} *${verb} объявления...*\n\n⏳ ${done} / ${filtered.length}\n[${bar(done)}]`;

  const msg = await bot.sendMessage(chatId, progressText(0), { parse_mode: "Markdown" });
  let lastUpdate = 0;
  const { ok, fail, firstError } = await runInBatches(
    filtered, (item) => stickyItem(String(item.item_id), stick),
    async (done) => {
      if (done - lastUpdate >= 20 || done === filtered.length) {
        lastUpdate = done;
        await bot.editMessageText(progressText(done), { chat_id: chatId, message_id: msg.message_id, parse_mode: "Markdown" }).catch(() => {});
      }
    },
  );
  invalidateCache();
  const text = firstError?.includes("прав")
    ? `${icon} *Нет прав для закрепления*`
    : `${icon} *Готово!*\n\n✅ ${ok}\n❌ Ошибок: ${fail}`;
  await bot.editMessageText(text, { chat_id: chatId, message_id: msg.message_id, parse_mode: "Markdown" });
}

async function cmdSetPriceForCountry(chatId, country, priceUsd) {
  const items = await fetchMyListingsCached();
  const filtered = items.filter(i => i.telegram_country === country);
  if (filtered.length === 0) { await bot.sendMessage(chatId, `📭 Нет объявлений для ${country}.`); return; }

  const bar = (done) => "▓".repeat(Math.round(done / filtered.length * 10)) + "░".repeat(10 - Math.round(done / filtered.length * 10));
  const progressText = (done) => `💸 *Меняю цены...*\n\n⏳ ${done} / ${filtered.length}\n[${bar(done)}]\n\n🌍 ${country} → $${priceUsd}`;

  const msg = await bot.sendMessage(chatId, progressText(0), { parse_mode: "Markdown" });
  let lastUpdate = 0;
  const { ok, fail, firstError } = await runInBatches(
    filtered, (item) => setPriceItem(String(item.item_id), priceUsd),
    async (done) => {
      if (done - lastUpdate >= 20 || done === filtered.length) {
        lastUpdate = done;
        await bot.editMessageText(progressText(done), { chat_id: chatId, message_id: msg.message_id, parse_mode: "Markdown" }).catch(() => {});
      }
    },
  );
  invalidateCache();
  const text = firstError && ok === 0
    ? `💸 *Ошибка смены цены*\n\n${firstError}`
    : `💸 *Цена изменена!*\n\n🌍 ${country} → $${priceUsd}\n✅ ${ok} | ❌ ${fail}`;
  await bot.editMessageText(text, { chat_id: chatId, message_id: msg.message_id, parse_mode: "Markdown" });
}

async function replyOrEdit(chatId, text, editMsgId, extra = {}) {
  if (editMsgId) {
    await bot.editMessageText(text, { chat_id: chatId, message_id: editMsgId, parse_mode: "Markdown", ...extra }).catch(() => {});
    if (extra.reply_markup?.keyboard) {
      await bot.sendMessage(chatId, "👆", { reply_markup: extra.reply_markup });
    }
  } else {
    await bot.sendMessage(chatId, text, { parse_mode: "Markdown", ...extra });
  }
}

async function cmdMyListings(chatId, editMsgId) {
  if (!LZT_TOKEN) { await replyOrEdit(chatId, "⚠️ LZT_TOKEN не настроен.", editMsgId); return; }
  try {
    const items = await fetchMyListingsCached();
    if (items.length === 0) { await replyOrEdit(chatId, "📭 Активных объявлений нет.", editMsgId, { reply_markup: mainKeyboard() }); return; }

    const byGroup = {};
    for (const item of items) {
      const c = item.telegram_country ?? "??";
      const st = getSpamType(item);
      const gk = groupKey(c, st, item.price ?? 0);
      if (!byGroup[gk]) byGroup[gk] = [];
      byGroup[gk].push(item);
    }

    const lines = [`📋 *Мои объявления (${items.length} шт):*\n`];
    for (const [gk, list] of Object.entries(byGroup)) {
      const { country, spamType, price } = parseGroupKey(gk);
      lines.push(`🌍 *${country}* | ${spamTypeName(spamType)} | ~$${price} — *${list.length} шт*`);
    }
    const totalRub = items.reduce((s, i) => s + (i.rub_price || 0), 0);
    lines.push(`\n💰 Всего если продать: ~${totalRub}₽`);

    await replyOrEdit(chatId, lines.join("\n"), editMsgId, { reply_markup: mainKeyboard() });
  } catch (err) {
    await replyOrEdit(chatId, `❌ Ошибка: ${err.message}`, editMsgId);
  }
}

async function cmdCompetitors(chatId, editMsgId) {
  const rows = await query(`
    SELECT DISTINCT ON (seller_name, country)
      seller_name, country, price_usd, price_rub, title, seen_at
    FROM lzt_competitor_prices
    WHERE seen_at > NOW() - INTERVAL '6 hours'
    ORDER BY seller_name, country, price_rub ASC
  `);
  const comps = rows.rows;

  if (comps.length === 0) {
    await replyOrEdit(chatId, "📊 Нет данных о конкурентах.\n\nНажми «🔄 Проверить сейчас»", editMsgId, { reply_markup: mainKeyboard() });
    return;
  }

  const byCountry = {};
  for (const c of comps) {
    if (!byCountry[c.country]) byCountry[c.country] = [];
    byCountry[c.country].push(c);
  }

  const lines = ["📊 *Конкуренты дешевле тебя (6ч):*\n"];
  for (const [country, list] of Object.entries(byCountry)) {
    lines.push(`🌍 *${groupLabel(country)}* (${list.length} чел.)`);
    for (const c of list.slice(0, 5)) {
      lines.push(`  👤 ${c.seller_name} — ${fmtPrice(c.price_usd, c.price_rub)}`);
    }
  }

  await replyOrEdit(chatId, lines.join("\n"), editMsgId, { reply_markup: mainKeyboard() });
}

async function cmdHistory(chatId, editMsgId) {
  const rows = await query(`
    SELECT title, price_usd, price_rub, status, updated_at
    FROM lzt_my_listings ORDER BY updated_at DESC LIMIT 20
  `);
  const items = rows.rows;
  if (items.length === 0) { await replyOrEdit(chatId, "📈 История пуста.", editMsgId, { reply_markup: mainKeyboard() }); return; }

  const lines = items.map(i => {
    const icon = i.status === "sold" ? "🛒" : i.status === "active" ? "✅" : "❌";
    const d = new Date(i.updated_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
    return `${icon} ${(i.title ?? "").slice(0, 35)} | ${fmtPrice(i.price_usd, i.price_rub)}\n   ${d}`;
  });
  await replyOrEdit(chatId, `📈 *История (последние 20):*\n\n${lines.join("\n\n")}`, editMsgId, { reply_markup: mainKeyboard() });
}

async function cmdWeeklyRevenue(chatId, editMsgId) {
  const rows = await query(`
    SELECT country, count(*) as cnt, sum(price_usd) as total_usd
    FROM lzt_my_listings
    WHERE status = 'sold' AND updated_at > NOW() - INTERVAL '10 days'
    GROUP BY country ORDER BY total_usd DESC
  `);
  const items = rows.rows;

  if (items.length === 0) {
    await replyOrEdit(chatId, "💰 За последние 10 дней продаж не зафиксировано.", editMsgId, { reply_markup: mainKeyboard() });
    return;
  }

  const totalUsd = items.reduce((s, r) => s + parseFloat(r.total_usd ?? "0"), 0);
  const totalCnt = items.reduce((s, r) => s + parseInt(r.cnt ?? "0"), 0);
  const lines = items.map(r => `  🌍 *${r.country}* — ${r.cnt} шт → *$${parseFloat(r.total_usd ?? "0").toFixed(2)}*`);

  await replyOrEdit(chatId,
    `💰 *Прибыль за 10 дней*\n\n` + lines.join("\n") +
    `\n\n📦 Всего продано: *${totalCnt} шт*\n💵 Итого: *$${totalUsd.toFixed(2)}*`,
    editMsgId, { reply_markup: mainKeyboard() }
  );
}

// ─── Monitor ──────────────────────────────────────────────────────────────────

let _monitorRunning = false;

// Защита от ложных «продано»: объявление считается проданным только если его нет в выдаче API
// SOLD_CONFIRM_RUNS проверок подряд. Если API вернул 0 объявлений (похоже на сбой) — ждём
// EMPTY_CONFIRM_RUNS проверок подряд, прежде чем поверить.
const SOLD_CONFIRM_RUNS = 2;
const EMPTY_CONFIRM_RUNS = 3;
const _missCounts = new Map();
let _emptyRuns = 0;

async function runMonitor(manual = false) {
  if (!LZT_TOKEN) return null;
  if (_monitorRunning) {
    console.warn("Monitor already running, skipping");
    if (manual) await notify("⏳ Мониторинг уже запущен, подожди...");
    return null;
  }
  _monitorRunning = true;
  try {
    let myItems = [];
    try {
      myItems = await fetchMyListings();
      _listingsCache = myItems;
      _listingsCacheTs = Date.now();
    } catch (err) {
      console.error("fetchMyListings failed:", err);
      if (manual) await notify(`❌ Ошибка загрузки объявлений: ${err.message}`);
      return null;
    }

    console.log(`Fetched ${myItems.length} listings`);

    const own = buildOwn(myItems);
    const autoregItems = myItems.filter(i => !i.item_origin || i.item_origin === "autoreg");
    const savedRows = await query(`SELECT * FROM lzt_my_listings WHERE status = 'active'`);
    const saved = new Map(savedRows.rows.map(r => [String(r.item_id), r]));

    // tier — «ценовая группа» объявления. Фиксируется при первом появлении и больше не пересчитывается
    // от текущей цены, поэтому настройки авто-снижения не теряются после смены цены.
    const tierById = new Map();

    const byGroup = {};
    const toInsert = [];
    const priceChanges = [];
    const rubSyncs = [];
    const tiersToSave = [];
    const autoBumpSyncs = [];

    for (const item of myItems) {
      const itemId = String(item.item_id);
      const priceUsd = item.price ?? 0;
      const priceRub = item.rub_price ?? 0;
      const country = item.telegram_country ?? "??";
      const origin = item.item_origin ?? "autoreg";
      const spamType = getSpamType(item);
      const autoBumpPeriod = item.auto_bump_period ?? 0;

      const prev = saved.get(itemId);

      let tier = prev?.tier;
      if (!tier) {
        tier = groupKey(country, spamType, priceUsd);
        if (prev) tiersToSave.push({ itemId, tier });
      }
      tierById.set(itemId, tier);

      if (origin === "autoreg") {
        const tp = parseGroupKey(tier);
        if (!byGroup[tier]) byGroup[tier] = { country: tp.country, spamType: tp.spamType, minPriceRub: priceRub, count: 0 };
        byGroup[tier].count++;
        if (priceRub < byGroup[tier].minPriceRub) byGroup[tier].minPriceRub = priceRub;
      }

      if (!prev) {
        toInsert.push({ itemId, title: item.title ?? itemId, priceUsd, priceRub, country, origin, spamType, autoBumpPeriod, tier });
      } else {
        // Смену цены определяем по USD: рублёвая цена плавает вместе с курсом и даёт ложные срабатывания.
        if (Math.abs(Number(prev.price_usd) - priceUsd) >= 0.005) {
          priceChanges.push({ item: { itemId, title: item.title, priceUsd, priceRub, country, spamType }, prev });
        } else if (Math.abs(Number(prev.price_rub) - priceRub) >= 1) {
          rubSyncs.push({ itemId, priceRub });
        }
        if ((prev.auto_bump_period ?? 0) !== autoBumpPeriod) {
          autoBumpSyncs.push({ itemId, autoBumpPeriod });
        }
        saved.delete(itemId);
      }
    }

    // Вставка новых
    for (const { itemId, title, priceUsd, priceRub, country, origin, spamType, autoBumpPeriod, tier } of toInsert) {
      await query(
        `INSERT INTO lzt_my_listings (item_id, title, price_usd, price_rub, country, status, item_origin, spam_type, auto_bump_period, tier)
         VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$8,$9)
         ON CONFLICT (item_id) DO UPDATE SET
           price_usd=EXCLUDED.price_usd, price_rub=EXCLUDED.price_rub,
           item_origin=EXCLUDED.item_origin, spam_type=EXCLUDED.spam_type,
           auto_bump_period=EXCLUDED.auto_bump_period,
           tier=COALESCE(lzt_my_listings.tier, EXCLUDED.tier),
           status='active', updated_at=NOW()`,
        [itemId, title, priceUsd, priceRub, country, origin, spamType, autoBumpPeriod, tier]
      );
    }

    // Tier для старых записей (миграция)
    for (const { itemId, tier } of tiersToSave) {
      await query(`UPDATE lzt_my_listings SET tier=$1 WHERE item_id=$2 AND tier IS NULL`, [tier, itemId]);
    }

    // Синхронизация статуса авто-подъёма (мог быть включён/выключен вручную на сайте)
    for (const { itemId, autoBumpPeriod } of autoBumpSyncs) {
      await query(`UPDATE lzt_my_listings SET auto_bump_period=$1, updated_at=NOW() WHERE item_id=$2`, [autoBumpPeriod, itemId]);
    }

    // Тихая синхронизация рублёвой цены (без уведомлений)
    for (const { itemId, priceRub } of rubSyncs) {
      await query(`UPDATE lzt_my_listings SET price_rub=$1 WHERE item_id=$2`, [priceRub, itemId]);
    }

    // Обновление цен
    for (const { item } of priceChanges) {
      await query(
        `UPDATE lzt_my_listings SET price_usd=$1, price_rub=$2, updated_at=NOW() WHERE item_id=$3`,
        [item.priceUsd, item.priceRub, item.itemId]
      );
    }

    // Уведомление об изменении цен
    if (priceChanges.length > 0) {
      const grouped = {};
      for (const { item, prev } of priceChanges) {
        const gk = `${item.country}::${item.spamType}`;
        if (!grouped[gk]) grouped[gk] = { count: 0, from: prev.price_usd, to: item.priceUsd };
        grouped[gk].count++;
        if (item.priceUsd < grouped[gk].to) grouped[gk].to = item.priceUsd;
      }
      const lines = Object.entries(grouped).map(([gk, g]) => {
        const [country, st] = gk.split("::");
        return `  🌍 *${country}* (${spamTypeName(st)}) — ${g.count} шт: $${Number(g.from).toFixed(2)} → *$${Number(g.to).toFixed(2)}*`;
      });
      await notify(`💰 *Цены обновились* (${priceChanges.length} шт)\n\n${lines.join("\n")}`, { parse_mode: "Markdown" });
    }

    // ─── Продано ───────────────────────────────────────────────────────────────
    // В saved остались только те, кого сейчас нет в выдаче API.
    if (myItems.length === 0 && savedRows.rows.length > 0) _emptyRuns++;
    else _emptyRuns = 0;
    const apiLooksBroken = myItems.length === 0 && savedRows.rows.length > 0 && _emptyRuns < EMPTY_CONFIRM_RUNS;

    for (const key of [..._missCounts.keys()]) if (!saved.has(key)) _missCounts.delete(key);

    const soldItems = [];
    if (apiLooksBroken) {
      console.warn(`API вернул 0 объявлений (${_emptyRuns}/${EMPTY_CONFIRM_RUNS}) — пропускаю определение продаж`);
    } else {
      for (const [itemId, row] of saved.entries()) {
        const n = (_missCounts.get(itemId) ?? 0) + 1;
        if (n >= SOLD_CONFIRM_RUNS) {
          _missCounts.delete(itemId);
          soldItems.push([itemId, row]);
        } else {
          _missCounts.set(itemId, n);
        }
      }
    }

    // Помечаем проданные (уведомления о продажах отключены; статистика — кнопка «Прибыль за 10 дней»)
    for (const [itemId] of soldItems) {
      await query(`UPDATE lzt_my_listings SET status='sold', updated_at=NOW() WHERE item_id=$1`, [itemId]);
    }

    // Авто-замена закрепа при продаже: освободившееся место занимает другое активное объявление
    // из ТОЙ ЖЕ страны и того же типа спама. Каждый случай обрабатывается отдельно — ошибка в одном не ломает остальные.
    for (const [soldItemId, prevRow] of soldItems) {
      try {
        const wasSticky = await query(`SELECT 1 FROM lzt_auto_sticky WHERE item_id = $1`, [soldItemId]);
        if (wasSticky.rows.length === 0) continue;

        await query(`DELETE FROM lzt_auto_sticky WHERE item_id = $1`, [soldItemId]);

        const currentStickyIds = (await query(`SELECT item_id FROM lzt_auto_sticky`)).rows.map(r => r.item_id);
        const placeholders = currentStickyIds.map((_, i) => `$${i + 4}`).join(",");
        const candidate = await query(
          `SELECT item_id, title FROM lzt_my_listings
           WHERE status = 'active' AND item_id != $1 AND country = $2 AND spam_type = $3
           ${currentStickyIds.length ? `AND item_id NOT IN (${placeholders})` : ""}
           ORDER BY price_usd ASC
           LIMIT 1`,
          [soldItemId, prevRow.country, prevRow.spam_type, ...currentStickyIds]
        );

        if (candidate.rows.length > 0) {
          const replacement = candidate.rows[0];
          await query(
            `INSERT INTO lzt_auto_sticky (item_id, title) VALUES ($1, $2) ON CONFLICT (item_id) DO NOTHING`,
            [replacement.item_id, replacement.title]
          );
          const res = await stickyItem(replacement.item_id, true).catch(err => ({ ok: false, error: err.message }));
          await notify(
            `🔁 *Авто-замена закрепа*\n\n` +
            `Продано (было закреплено): «${esc(prevRow.title || soldItemId)}»\n` +
            `Новый закреп: «${esc(replacement.title || replacement.item_id)}»` +
            (res.ok ? "" : `\n⚠️ Ошибка закрепления: ${esc(res.error)}`),
            { parse_mode: "Markdown" }
          );
        } else {
          await notify(
            `⚠️ *Закреп освободился, но нет активных объявлений для замены*\n\n` +
            `Продано: «${esc(prevRow.title || soldItemId)}»\n` +
            `Подходящих объявлений (${esc(prevRow.country)}, ${spamTypeName(prevRow.spam_type)}) не осталось — слот закрепа временно пуст.`,
            { parse_mode: "Markdown" }
          );
        }
      } catch (err) {
        console.error(`Sticky replacement failed for ${soldItemId}:`, err);
      }
    }

    // Авто-подъём: перенос слота автоподнятия при продаже (на другое объявление, лучше из той же страны)
    for (const [soldItemId, prevRow] of soldItems) {
      try {
        const bumpHours = prevRow.auto_bump_period ?? 0;
        if (!bumpHours || bumpHours <= 0) continue;

        const candidate = await query(
          `SELECT item_id, title FROM lzt_my_listings
           WHERE status = 'active' AND item_id != $1 AND (auto_bump_period IS NULL OR auto_bump_period = 0)
           ORDER BY (country = $2) DESC, updated_at ASC
           LIMIT 1`,
          [soldItemId, prevRow.country]
        );

        if (candidate.rows.length > 0) {
          const replacement = candidate.rows[0];
          const res = await autoBumpItem(replacement.item_id, bumpHours).catch(err => ({ ok: false, error: err.message }));
          if (res.ok) {
            await query(`UPDATE lzt_my_listings SET auto_bump_period=$1 WHERE item_id=$2`, [bumpHours, replacement.item_id]);
          }
          await notify(
            `🚀🔁 *Авто-подъём перенесён*\n\n` +
            `Продано (было авто-поднятие каждые ${bumpHours} ч): «${esc(prevRow.title || soldItemId)}»\n` +
            `Новый слот: «${esc(replacement.title || replacement.item_id)}»` +
            (res.ok ? "" : `\n⚠️ Ошибка: ${esc(res.error)}`),
            { parse_mode: "Markdown" }
          );
        } else {
          await notify(
            `⚠️ *Слот авто-подъёма освободился, но нет объявлений для замены*\n\n` +
            `Продано (было авто-поднятие каждые ${bumpHours} ч): «${esc(prevRow.title || soldItemId)}»`,
            { parse_mode: "Markdown" }
          );
        }
      } catch (err) {
        console.error(`Auto-bump transfer failed for ${soldItemId}:`, err);
      }
    }

    // Авто-закреп: подтверждаем закреп только там, где сайт не показывает, что объявление уже закреплено
    // (если API не отдаёт признак закрепа — закрепляем как раньше).
    try {
      const autoStickyRows = await query(`SELECT item_id FROM lzt_auto_sticky`);
      const myById = new Map(myItems.map(i => [String(i.item_id), i]));
      const toStick = [];
      for (const { item_id } of autoStickyRows.rows) {
        const it = myById.get(String(item_id));
        if (!it) continue; // нет в выдаче (продано/снято) — не трогаем
        const flag = it.is_sticky ?? it.isSticky;
        if (flag === 1 || flag === true || flag === "1") continue;
        toStick.push(String(item_id));
      }
      if (toStick.length > 0) {
        const { ok, fail, firstError } = await runInBatches(toStick, (id) => stickyItem(id, true));
        console.log(`Auto-sticky: ok=${ok} fail=${fail}${firstError ? ` (${firstError})` : ""}`);
      }
    } catch (err) {
      console.error("Auto-sticky failed:", err);
    }

    // ─── Мониторинг конкурентов ────────────────────────────────────────────────
    const autoUndercutSettings = await getAutoUndercutSettings();
    const cheapestMemo = new Map(); // один поиск по рынку на (страна, тип спама) за проход

    for (const [gk, { country, spamType, minPriceRub }] of Object.entries(byGroup)) {
      try {
        const targetPriceStr = autoUndercutSettings.get(gk);

        if (targetPriceStr) {
          const targetPrice = parseFloat(targetPriceStr);
          const memoKey = `${country}::${spamType}`;
          if (!cheapestMemo.has(memoKey)) {
            cheapestMemo.set(memoKey, await fetchCheapestMarketCompetitor(country, spamType, own));
          }
          const cheapestInMarket = cheapestMemo.get(memoKey);

          if (cheapestInMarket) {
            const marketPriceUsd = cheapestInMarket.price ?? 0;
            const sellerName = cheapestInMarket.seller?.username ?? "Unknown";
            const myCategoryItems = myItems.filter(i =>
              (!i.item_origin || i.item_origin === "autoreg") &&
              tierById.get(String(i.item_id)) === gk
            );
            const myMinPrice = myCategoryItems.length > 0
              ? Math.min(...myCategoryItems.map(i => i.price ?? 0))
              : Infinity;

            await query(`DELETE FROM lzt_competitor_prices WHERE country = $1`, [gk]);
            await query(
              `INSERT INTO lzt_competitor_prices (item_id, seller_name, seller_id, price_usd, price_rub, country, title)
               VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [String(cheapestInMarket.item_id), sellerName, String(cheapestInMarket.seller?.user_id ?? "0"),
               marketPriceUsd, cheapestInMarket.rub_price ?? 0, gk, cheapestInMarket.title ?? ""]
            );

            if (marketPriceUsd < myMinPrice) {
              const actionKey = `lower::${targetPriceStr}::${Number(marketPriceUsd).toFixed(2)}`;
              const lastAct = await getLastAction(gk);
              if (lastAct !== actionKey) {
                const itemsToLower = myCategoryItems.filter(i => (i.price ?? 0) > targetPrice);
                if (itemsToLower.length > 0) {
                  const { ok } = await runInBatches(itemsToLower, (item) => setPriceTracked(item, targetPriceStr));
                  await setLastAction(gk, actionKey);
                  await notify(
                    `📉 *Авто-снижение*\n📌 ${groupLabel(gk)}\n\n` +
                    `👤 Конкурент *${sellerName}* выставил $${Number(marketPriceUsd).toFixed(2)}\n` +
                    `💸 Снизил: *${ok}* объявлений → *$${targetPriceStr}*`,
                    { parse_mode: "Markdown" }
                  );
                }
              }
            } else if (marketPriceUsd > myMinPrice) {
              const newPrice = Math.max(targetPrice, marketPriceUsd - 0.01);
              const newPriceStr = newPrice.toFixed(2);
              const actionKey = `raise::${newPriceStr}`;
              const lastAct = await getLastAction(gk);
              if (lastAct !== actionKey) {
                const itemsToRaise = myCategoryItems.filter(i => (i.price ?? 0) < newPrice - 0.001);
                if (itemsToRaise.length > 0) {
                  const { ok } = await runInBatches(itemsToRaise, (item) => setPriceTracked(item, newPriceStr));
                  await setLastAction(gk, actionKey);
                  await notify(
                    `📈 *Авто-подъём*\n📌 ${groupLabel(gk)}\n\n` +
                    `👤 Конкурент *${sellerName}* поднял до $${Number(marketPriceUsd).toFixed(2)}\n` +
                    `💰 Поднял: *${ok}* объявлений → *$${newPriceStr}*`,
                    { parse_mode: "Markdown" }
                  );
                }
              }
            }

            await query(
              `INSERT INTO lzt_notified (item_id, price_usd) VALUES ($1,$2)
               ON CONFLICT (item_id) DO UPDATE SET price_usd=EXCLUDED.price_usd, notified_at=NOW()`,
              [String(cheapestInMarket.item_id), marketPriceUsd]
            );
          }
          continue;
        }

        // Обычный режим: просто запоминаем конкурентов дешевле нас (для меню «Конкуренты дешевле»)
        const competitors = await fetchCompetitorsByGroup(country, spamType, minPriceRub, own);
        if (competitors.length === 0) continue;

        await query(`DELETE FROM lzt_competitor_prices WHERE country = $1`, [gk]);
        for (const comp of competitors) {
          await query(
            `INSERT INTO lzt_competitor_prices (item_id, seller_name, seller_id, price_usd, price_rub, country, title)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [String(comp.item_id), comp.seller?.username ?? "Unknown", String(comp.seller?.user_id ?? "0"),
             comp.price ?? 0, comp.rub_price ?? 0, gk, comp.title ?? ""]
          );
        }
        // Уведомление "Новый конкурент" отключено по просьбе пользователя.
      } catch (err) {
        console.warn(`Competitor check failed for ${gk}:`, err.message);
      }
    }

    await query(`DELETE FROM lzt_notified WHERE notified_at < NOW() - INTERVAL '7 days'`).catch(() => {});
    console.log(`Monitor done. myItems=${myItems.length}, autoreg=${autoregItems.length}`);

    return {
      total: autoregItems.length,
      groups: Object.fromEntries(Object.entries(byGroup).map(([gk, v]) => [gk, { count: v.count, minRub: v.minPriceRub }]))
    };
  } finally {
    _monitorRunning = false;
  }
}

// ─── Прогрев кеша из БД ───────────────────────────────────────────────────────

async function warmCacheFromDb() {
  try {
    const rows = await query(`SELECT * FROM lzt_my_listings WHERE status = 'active' ORDER BY updated_at DESC`);
    if (rows.rows.length > 0) {
      _listingsCache = rows.rows.map(r => ({
        item_id: r.item_id,
        title: r.title,
        price: r.price_usd,
        rub_price: r.price_rub,
        telegram_country: r.country,
        item_origin: r.item_origin ?? "autoreg",
        telegram_spam_block: r.spam_type === "clean" ? -1 : r.spam_type === "spam" ? 1 : 0,
        _spam_type: r.spam_type,
      }));
      _listingsCacheTs = Date.now();
      console.log(`✅ Cache warmed from DB: ${rows.rows.length} items`);
    }
  } catch (err) {
    console.warn("Cache warmup failed:", err.message);
  }
}

// ─── Старт ────────────────────────────────────────────────────────────────────

async function start() {
  await initDb();
  await warmCacheFromDb();
  setTimeout(async () => {
    try { await runMonitor(); } catch (err) { console.error("Initial monitor failed:", err); }
  }, 10_000);
  setInterval(async () => {
    try { await runMonitor(); } catch (err) { console.error("Periodic monitor failed:", err); }
  }, 5 * 60 * 1000);
  console.log("✅ Monitor started (every 5 min)");
}

start().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
