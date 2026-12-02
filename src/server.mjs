import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const properties = {
  id: { type: 'string', minLength: 1, maxLength: 80 },
  after: { type: 'string', minLength: 1, maxLength: 80 },
  title: { type: 'string', minLength: 1, maxLength: 120 },
  from: { type: 'string', maxLength: 10 },
  to: { type: 'string', maxLength: 10 },
  version: { type: 'integer', minimum: 1 }
};
const define = (name, title, description, kind, keys, required = keys) => ({
  name, title, description, kind,
  input: { type: 'object', properties: Object.fromEntries(keys.map(key => [key, properties[key]])), required, additionalProperties: false }
});
export const manifest = [
  define('bi_report_list', 'Список отчётов', 'Показывает доступные сотруднику сохранённые отчёты.', 'read', ['after'], []),
  define('bi_report_get', 'Открыть отчёт', 'Возвращает название и настройки сохранённого отчёта.', 'read', ['id']),
  define('bi_report_run', 'Рассчитать отчёт', 'Рассчитывает продажи за выбранный интервал по дням.', 'read', ['id', 'from', 'to'], ['id']),
  define('bi_report_preview', 'Предпросмотр отчёта', 'Рассчитывает показатели будущего отчёта без сохранения.', 'read', ['title', 'from', 'to']),
  define('bi_report_save', 'Сохранить отчёт', 'Сохраняет новый отчёт или добавляет версию существующего отчёта.', 'write', ['id', 'version', 'title', 'from', 'to'], ['title', 'from', 'to'])
];

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, 'Укажите дату в формате ГГГГ-ММ-ДД.');
  const ts = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== value) fail(400, 'Укажите существующую календарную дату.');
  return ts;
}
function period(from, to) {
  const length = day(to) - day(from);
  if (length < 0 || length > 366 * 86400000) fail(400, 'Период должен быть не длиннее года.');
}
function verify(secret, ts, raw, signature) {
  return /^[a-f0-9]{64}$/.test(signature ?? '') && timingSafeEqual(
    createHmac('sha256', secret).update(ts + '.').update(raw).digest(), Buffer.from(signature, 'hex')
  );
}

export function createApp({ connections, fixture, database = ':memory:', clock = Date.now }) {
  if (fixture !== true) throw new Error('Этот запуск поддерживает только явно включённый тестовый источник.');
  if (!Array.isArray(connections)) throw new Error('Подключения должны быть массивом.');
  connections = connections.map(c => {
    if (!c || typeof c.host !== 'string' || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(c.host)
      || typeof c.member !== 'string' || !c.member || c.member.length > 128
      || typeof c.path !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(c.path)
      || typeof c.secret !== 'string' || c.secret.length < 32
      || !Array.isArray(c.users) || !c.users.every(u => Number.isSafeInteger(u) && u > 0)
      || (c.currency !== undefined && (typeof c.currency !== 'string' || !/^[A-Z]{3}$/.test(c.currency)))) {
      throw new Error('Некорректное подключение.');
    }
    const sales = c.sales ?? [];
    if (!Array.isArray(sales) || !sales.every(row => row && c.users.includes(row.userId)
      && Number.isSafeInteger(row.revenueMinor) && Number.isFinite(day(row.day)))) {
      throw new Error('Некорректные строки тестового источника.');
    }
    const sum = sales.reduce((total, row) => total + Math.abs(row.revenueMinor), 0);
    if (!Number.isSafeInteger(sum)) throw new Error('Сумма тестового источника превышает допустимое значение.');
    return { ...c, host: c.host.toLowerCase(), sales };
  });
  for (const key of [c => c.path, c => c.secret, c => JSON.stringify([c.host, c.member])]) {
    if (new Set(connections.map(key)).size !== connections.length) throw new Error('Обнаружено повторное подключение или ключ.');
  }
  if (database !== ':memory:') {
    try {
      closeSync(openSync(database, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stats = lstatSync(database);
    if (!stats.isFile() || (stats.mode & 0o077)) throw new Error('Файл BI_DB должен быть обычным файлом с доступом только владельца.');
  }
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS versions (
      portal TEXT NOT NULL, owner INTEGER NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
      title TEXT NOT NULL, from_day TEXT NOT NULL, to_day TEXT NOT NULL,
      PRIMARY KEY (portal, owner, id, version)
    );
    CREATE TABLE IF NOT EXISTS nonces (
      portal TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (portal, nonce)
    );
  `);
  const latest = db.prepare('SELECT id, version, title, from_day AS "from", to_day AS "to" FROM versions WHERE portal=? AND owner=? AND id=? ORDER BY version DESC LIMIT 1');
  const list = db.prepare('SELECT id, MAX(version) AS version FROM versions WHERE portal=? AND owner=? AND id>? GROUP BY id ORDER BY id LIMIT 51');
  const insert = db.prepare('INSERT INTO versions VALUES (?,?,?,?,?,?,?)');
  const expire = db.prepare('DELETE FROM nonces WHERE expires <= ?');
  const nonce = db.prepare('INSERT OR IGNORE INTO nonces VALUES (?,?,?)');

  function calculate(actor, spec) {
    period(spec.from, spec.to);
    const points = new Map();
    for (const sale of actor.connection.sales ?? []) {
      if (sale.userId !== actor.user || sale.day < spec.from || sale.day > spec.to) continue;
      const point = points.get(sale.day) ?? { day: sale.day, deals: 0, revenueMinor: 0 };
      point.deals += 1;
      point.revenueMinor += sale.revenueMinor;
      points.set(sale.day, point);
    }
    const series = [...points.values()].sort((a, b) => a.day.localeCompare(b.day));
    return { ...spec, source: 'fixture', currency: actor.connection.currency ?? 'BYN', series,
      deals: series.reduce((sum, p) => sum + p.deals, 0), revenueMinor: series.reduce((sum, p) => sum + p.revenueMinor, 0) };
  }

  function call(actor, tool, args) {
    const def = manifest.find(item => item.name === tool);
    if (!def) fail(404, 'Инструмент не найден.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) fail(400, 'Аргументы должны быть объектом.');
    for (const key of def.input.required) if (!Object.hasOwn(args, key)) fail(400, 'Недостаточно аргументов.');
    for (const [key, value] of Object.entries(args)) {
      const prop = Object.hasOwn(def.input.properties, key) && def.input.properties[key];
      if (!prop || (prop.type === 'integer' ? !Number.isSafeInteger(value) || value < 1 :
        typeof value !== 'string' || !value.trim() || (prop.maxLength && value.length > prop.maxLength))) fail(400, 'Недопустимые аргументы.');
    }
    const { portal, user } = actor;
    if (tool === 'bi_report_list') {
      if (args.after && !/^[a-zA-Z0-9_-]+$/.test(args.after)) fail(400, 'Недопустимый курсор.');
      const page = list.all(portal, user, args.after ?? '');
      const reports = page.slice(0, 50).map(({id}) => latest.get(portal, user, id));
      return { reports, next: page.length > 50 ? reports.at(-1).id : null };
    }
    if (tool === 'bi_report_preview') return calculate(actor, { title: args.title, from: args.from, to: args.to });
    if (args.id && !/^[a-zA-Z0-9_-]+$/.test(args.id)) fail(400, 'Недопустимый идентификатор отчёта.');
    if (tool === 'bi_report_save') {
      period(args.from, args.to);
      if (Boolean(args.id) !== Boolean(args.version)) fail(400, 'Для правки укажите идентификатор и текущую версию.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = args.id && latest.get(portal, user, args.id);
        if (args.id && !existing) fail(404, 'Отчёт не найден.');
        if (existing && existing.version !== args.version) fail(409, 'У отчёта уже есть новая версия.');
        const id = args.id ?? crypto.randomUUID();
        const version = (existing?.version ?? 0) + 1;
        insert.run(portal, user, id, version, args.title.trim(), args.from, args.to);
        db.exec('COMMIT');
        return { id, version, title: args.title.trim(), from: args.from, to: args.to };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    const report = latest.get(portal, user, args.id);
    if (!report) fail(404, 'Отчёт не найден.');
    if (tool === 'bi_report_get') return report;
    return calculate(actor, { ...report, from: args.from ?? report.from, to: args.to ?? report.to });
  }

  const server = createServer(async (req, res) => {
    const reply = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
    try {
      if (req.method === 'GET' && req.url === '/health') return reply(200, { status: 'ok', ready: true, connections: connections.length, source: 'fixture', commit: process.env.APP_COMMIT ?? null });
      const route = /^\/([A-Za-z0-9_-]+)\/api\/mcp\/(manifest|call)$/.exec(req.url);
      if (!route || req.method !== (route[2] === 'manifest' ? 'GET' : 'POST')) fail(404, 'Маршрут не найден.');
      const [, path, operation] = route;
      const connection = connections.find(c => c.path === path && c.member === req.headers['x-shef-member']);
      const ts = req.headers['x-shef-ts'];
      const now = Math.floor(clock() / 1000);
      if (!connection || !/^\d{10}$/.test(ts ?? '') || Math.abs(now - Number(ts)) > 300) fail(401, 'Подключение не подтверждено.');
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 65536) fail(413, 'Запрос слишком большой.');
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      if (!verify(connection.secret, ts, raw, req.headers['x-shef-signature'])) fail(401, 'Подпись запроса не совпадает.');
      if (operation === 'manifest') {
        if (raw.length) fail(400, 'Манифест запрашивается без тела.');
        return reply(200, { tools: manifest });
      }
      let body;
      try { body = JSON.parse(raw); } catch { fail(400, 'Некорректный JSON.'); }
      const user = body?.who?.user_id;
      if (body?.ts !== Number(ts) || body?.who?.member_id !== connection.member || typeof body?.who?.host !== 'string' || body.who.host.toLowerCase() !== connection.host || !connection.users.includes(user)) fail(401, 'Сотрудник или портал не подтверждены.');
      if (typeof body.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(body.nonce)) fail(400, 'Некорректный nonce.');
      const portal = JSON.stringify([connection.host, connection.member]);
      expire.run(now);
      if (!nonce.run(portal, body.nonce, now + 601).changes) fail(409, 'Повторный запрос.');
      try {
        const result = call({ connection, portal, user }, body.tool, body.args);
        return reply(200, { content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (error) {
        if (!error.status) throw error;
        return reply(200, { isError: true, content: [{ type: 'text', text: error.message }], _meta: { code: 'bi_' + error.status } });
      }
    } catch (error) {
      if (!res.headersSent) reply(error.status ?? 500, { error: error.status ? error.message : 'Ошибка сервиса BI.' });
    }
  });
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const connections = JSON.parse(process.env.BI_CONNECTIONS ?? '[]');
  const app = createApp({ connections, fixture: process.env.BI_FIXTURE === '1', database: process.env.BI_DB ?? 'bi.sqlite' });
  app.listen(Number(process.env.PORT ?? 3101), process.env.HOST ?? '127.0.0.1');
}
