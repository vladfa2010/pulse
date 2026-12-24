#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════
// PULSE — диспетчер терминала «ИИ хедж-фонд» (ТЗ-284, Задача 1: изоляция per-user)
//
// Механизм (a): per-user DSH_HOME + диспетчер внутри одного контейнера.
// dsh-хост одноинстансовый (один DSH_HOME на процесс, бут-токен = общая сессия),
// поэтому каждому пользователю — свой процесс dsh со своим домом:
//   /opt/dsh-trading/users/<uid>/  (клон template-home)
//
// Поток входа (SSO):
//   1. Пользователь в PULSE жмёт «Открыть терминал» → GET /api/hedge-fund/launch-token
//      → {url: "<TERMINAL>/?launch=<jwt>"}.
//   2. Диспетчер принимает GET /?launch=<jwt> → верифицирует HS256-JWT
//      (TERMINAL_SSO_SECRET, exp) → userId → стартует/находит инстанс →
//      ставит HttpOnly-куку pt_user (сессия диспетчера) и делает 302 на
//      /<path>?token=<бут-токер инстанса>.
//   3. Последующие запросы с кукой pt_user проксируются в инстанс пользователя
//      (HTTP/SSE/WebSocket; кука диспетчера вырезается, куки dsh сохраняются).
//
// Жизненный цикл: инстанс стартует по требованию (~3–8 c), TTL простоя
// DISPATCHER_IDLE_TTL_MS (по умолчанию 15 мин) → SIGTERM. Кап одновременных
// инстансов DISPATCHER_MAX_INSTANCES (по умолчанию 6) — LRU-вытеснение.
//
// Отчётность: при готовности инстанса диспетчер POST /api/hedge-fund/sessions
// (сервисный PULSE_API_TOKEN, session_id = uuid, передаётся инстансу через
// env PULSE_SESSION_ID) — bridge-плагин в терминале шлёт финальный отчёт по
// workspace/session-stop (см. @dshtrading/pulse-bridge в форке).
//
// Зависимости: только stdlib Node 24. Проверка JWT HS256 — node:crypto.
// ═══════════════════════════════════════════════════════════════════════════

import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

// ── Конфигурация ────────────────────────────────────────────────────────────

const LISTEN_HOST = process.env.DISPATCHER_HOST || '0.0.0.0'
const LISTEN_PORT = Number(process.env.DISPATCHER_PORT || 8888)
const SSO_SECRET = process.env.TERMINAL_SSO_SECRET || ''
const USERS_ROOT = process.env.DISPATCHER_USERS_ROOT || '/opt/dsh-trading/users'
const TEMPLATE_HOME = process.env.DISPATCHER_TEMPLATE_HOME || '/opt/dsh-trading/users/.template'
const DSH_BIN = process.env.DISPATCHER_DSH_BIN || 'dsh'
const PROFILE = process.env.DISPATCHER_PROFILE || 'trading-web'
const PORT_BASE = Number(process.env.DISPATCHER_PORT_BASE || 18000)
const PORT_MAX = Number(process.env.DISPATCHER_PORT_MAX || 18050)
const IDLE_TTL_MS = Number(process.env.DISPATCHER_IDLE_TTL_MS || 15 * 60 * 1000)
const MAX_INSTANCES = Number(process.env.DISPATCHER_MAX_INSTANCES || 6)
const SPAWN_TIMEOUT_MS = Number(process.env.DISPATCHER_SPAWN_TIMEOUT_MS || 60_000)
const UI_READY_TIMEOUT_MS = Number(process.env.DISPATCHER_UI_READY_TIMEOUT_MS || 30_000)
const PULSE_API = (process.env.PULSE_API_URL || 'https://pulse.inside-trade.ru').replace(/\/$/, '')
const PULSE_TOKEN_PATH = process.env.PULSE_TOKEN_PATH || '/opt/dsh-trading/.credentials.yaml'
const PULSE_SESSIONS_URL = process.env.PULSE_SESSIONS_URL || `${PULSE_API}/api/hedge-fund/sessions`
const COOKIE_NAME = 'pt_user'
// M-1 (аудит ИБ): кука 60 мин — окно доступа после отзыва подписки сжато с 12 ч
const COOKIE_TTL_MS = 60 * 60 * 1000
// M-4 (аудит ИБ): инстансы юзеров работают от отдельного uid/gid — их процессы
// не читают /proc/environ диспетчера (root) и не трогают чужие дома.
const INSTANCE_UID = Number(process.env.DISPATCHER_INSTANCE_UID || 1001)
const INSTANCE_GID = Number(process.env.DISPATCHER_INSTANCE_GID || 1001)
// L-1 (аудит ИБ): per-user rate-limit на /?launch (окно 10 мин)
const LAUNCH_WINDOW_MS = 10 * 60 * 1000
const LAUNCH_MAX_PER_WINDOW = 5

const log = (...args) => console.log('[dispatcher]', new Date().toISOString(), ...args)
const warn = (...args) => console.warn('[dispatcher]', new Date().toISOString(), 'WARN', ...args)

// ── Per-user egress-прокси (аудит ИБ C-1 + H-1) ─────────────────────────────
// Каждый per-user инстанс получает СВОЙ egress-порт (127.0.0.1 внутри контейнера).
// Прокси инжектит svc-токен (никогда не попадает в user land) и ПРИНУДИТЕЛЬНО
// подставляет user_id владельца инстанса: подделка user_id изнутри невозможна.
// Allowlist путей: отчёты/сессии + рынок.
const EGRESS_ALLOW = [
  { prefix: '/reports', target: '/api/hedge-fund/reports', methods: ['POST'] },
  { prefix: '/sessions', target: '/api/hedge-fund/sessions', methods: ['POST'] },
  { prefix: '/market', target: '/api/market', methods: ['GET'] },
]

/** Egress-сервер одного пользователя: port на loopback, user_id принудительно.
 * EADDRINUSE не роняет диспетчер: пробуем порт, при занятости — следующий. */
async function createUserEgress(userId, port) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const route = EGRESS_ALLOW.find((r) => url.pathname.startsWith(r.prefix))
      const token = serviceToken()
      if (!route || !route.methods.includes(req.method || '') || !token) {
        res.writeHead(route && token ? 405 : 404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      const targetPath = route.target + url.pathname.slice(route.prefix.length) + url.search
      let body = req.method === 'POST' ? await readBody(req) : undefined
      // H-1: user_id из тела НЕ доверяем — перетираем владельцем инстанса
      if (body !== undefined && route.prefix !== '/market') {
        try {
          const parsed = JSON.parse(body.toString('utf8') || '{}')
          parsed.user_id = userId
          body = Buffer.from(JSON.stringify(parsed))
        } catch {
          /* тело не JSON — отправим как есть, бэкенд ответит 400 */
        }
      }
      const upstream = await fetch(`${PULSE_API}${targetPath}`, {
        method: req.method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': 'pulse-terminal-egress/1.0',
        },
        body,
      })
      const bodyText = await upstream.text()
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' })
      res.end(bodyText)
    } catch (err) {
      warn('egress error for', userId, err && err.message)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('egress error')
    }
  })
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = port + attempt
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(candidate, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
      })
      if (candidate !== port) log('egress port shifted for', userId, ':', port, '→', candidate)
      return { close: () => new Promise((resolve) => server.close(resolve)), port: candidate }
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') continue
      warn('egress listen failed for', userId, err && err.message)
      throw err
    }
  }
  throw new Error('no free egress port for ' + userId)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(Buffer.alloc(0)))
  })
}

/** Рекурсивный chown дома на uid инстансов. Symlink'и — только lchown (иначе
 * chownSync последовал бы по ссылке в /app/packages и менял владельца репо). */
function chownTree(dir, uid, gid) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const p = path.join(dir, entry.name)
    try {
      if (entry.isSymbolicLink()) { fs.lchownSync(p, uid, gid); continue }
      if (entry.isDirectory()) { chownTree(p, uid, gid); fs.chownSync(p, uid, gid); continue }
      fs.chownSync(p, uid, gid)
    } catch { /* best effort */ }
  }
  try { fs.chownSync(dir, uid, gid) } catch { /* ok */ }
}

// ── Сервисный токен PULSE (для POST /sessions и egress) ────────────────────

let cachedServiceToken = null
function serviceToken() {
  if (cachedServiceToken) return cachedServiceToken
  try {
    const raw = fs.readFileSync(PULSE_TOKEN_PATH, 'utf8')
    // refs: PULSE_API_TOKEN: "..." (возможен folded-перенос вида "aaa\<пробелы>bbb")
    const m = raw.match(/PULSE_API_TOKEN:\s*"((?:[^"\\]|\\[\s\S])*)"/)
    if (!m) return null
    cachedServiceToken = m[1].replace(/\\\s*/g, '')
    return cachedServiceToken
  } catch {
    return null
  }
}

function deepSeekKey() {
  try {
    const raw = fs.readFileSync(PULSE_TOKEN_PATH, 'utf8')
    const m = raw.match(/DEEPSEEK_API_KEY:\s*"((?:[^"\\]|\\[\s\S])*)"/)
    return m ? m[1].replace(/\\\s*/g, '') : ''
  } catch {
    return ''
  }
}

async function postSessionStart(userId, sessionId) {
  const token = serviceToken()
  if (!token) {
    warn('PULSE_API_TOKEN not found — session start not reported')
    return
  }
  try {
    const res = await fetch(PULSE_SESSIONS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ session_id: sessionId, user_id: userId }),
    })
    if (!res.ok) warn('POST sessions →', res.status)
  } catch (err) {
    warn('POST sessions failed:', err && err.message)
  }
}

// ── SSO JWT (HS256) ─────────────────────────────────────────────────────────

function verifyLaunchJwt(token) {
  if (!SSO_SECRET) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [headerB64, payloadB64, signatureB64] = parts
  let header
  let payload
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'))
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (header.alg !== 'HS256') return null
  const expected = crypto.createHmac('sha256', SSO_SECRET).update(`${headerB64}.${payloadB64}`).digest('base64url')
  const a = Buffer.from(expected)
  const b = Buffer.from(signatureB64)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  const now = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || payload.exp < now) return null
  if (typeof payload.sub !== 'string' || !/^[0-9a-fA-F-]{8,64}$/.test(payload.sub)) return null
  // M-5: jti одноразовый в пределах TTL (реPLAY launch-ссылки невозможен)
  if (typeof payload.jti !== 'string' || payload.jti.length < 16 || payload.jti.length > 64) return null
  if (usedJtis.has(payload.jti)) return null
  usedJtis.set(payload.jti, (payload.exp || now) * 1000)
  return payload
}

// ── Куки сессии диспетчера ─────────────────────────────────────────────────

const sessions = new Map()

function sessionUser(req) {
  const raw = req.headers.cookie || ''
  const match = raw.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`))
  if (!match) return null
  const entry = sessions.get(match[1])
  if (!entry || entry.expiresAt < Date.now()) {
    if (entry) sessions.delete(match[1])
    return null
  }
  return entry.userId
}

function createSession(userId) {
  const id = crypto.randomBytes(24).toString('base64url')
  sessions.set(id, { userId, expiresAt: Date.now() + COOKIE_TTL_MS })
  return id
}

// ── Инстансы пользователей ─────────────────────────────────────────────────

const instances = new Map()
const usedPorts = new Set()
const inflight = new Map() // per-user promise-лок против гонки параллельных launch (M-3)
const usedJtis = new Map() // одноразовость launch-JWT (M-5): jti → expiresAt
const launchHits = new Map() // L-1: userId → [timestamps]

function allocPort() {
  for (let p = PORT_BASE; p <= PORT_MAX; p += 1) {
    if (!usedPorts.has(p)) return p
  }
  return null
}

function userHome(userId) {
  return path.join(USERS_ROOT, userId)
}

// Клон template-home для нового пользователя (symlink'и абсолютные — копируются как ссылки).
// Аудит ИБ C-1: в дом НЕ копируется svc .credentials.yaml — вместо него пишется
// файл, содержащий ТОЛЬКО ключ DeepSeek (нужен LLM-агенту). PULSE_API_TOKEN живёт
// только в диспетчере и инжектится через egress-прокси. Дом — chmod 700 (H-1:
// чужие процессы в контейнере не читают файлы соседа).
function ensureUserHome(userId) {
  const home = userHome(userId)
  if (fs.existsSync(path.join(home, 'profiles', PROFILE))) return
  fs.mkdirSync(path.dirname(home), { recursive: true })
  fs.cpSync(TEMPLATE_HOME, home, { recursive: true })
  chownTree(home, INSTANCE_UID, INSTANCE_GID)
  // M-3: файл кредов пишем ВСЕГДА (svc-креды template подменяются безусловно)
  const dsk = deepSeekKey()
  const credContent = dsk
    ? `version: 1\nrefs:\n  # Только LLM-ключ. PULSE-сервисный токен НЕ выдаётся (egress-прокси диспетчера).\n  DEEPSEEK_API_KEY: "${dsk}"\n`
    : 'version: 1\nrefs: {}\n'
  const credPath = path.join(home, '.credentials.yaml')
  fs.writeFileSync(credPath, credContent, { mode: 0o600 })
  // файл пишет root (диспетчер) — отдаём владение uid инстансов, иначе dsh не прочитает
  try { fs.chownSync(credPath, INSTANCE_UID, INSTANCE_GID) } catch { /* ok */ }
  try { fs.chmodSync(home, 0o700) } catch { /* best effort */ }
  log('home cloned for', userId)
}

const TOKEN_LINE = /dsh web:\s*http:\/\/[^\s?]+\?token=([^\s]+)/

async function startInstance(userId) {
  const existing = instances.get(userId)
  if (existing) {
    existing.lastActivity = Date.now()
    return existing
  }
  // M-3: in-flight лок — параллельные launch одного юзера ждут первый spawn
  if (inflight.has(userId)) return inflight.get(userId)
  const promise = startInstanceInner(userId).finally(() => inflight.delete(userId))
  inflight.set(userId, promise)
  return promise
}

async function startInstanceInner(userId) {
  const existing = instances.get(userId)
  if (existing) {
    existing.lastActivity = Date.now()
    return existing
  }

  // Кап инстансов: вытесняем самый давно неактивный
  if (instances.size >= MAX_INSTANCES) {
    const lru = [...instances.values()].sort((x, y) => x.lastActivity - y.lastActivity)[0]
    warn('instance cap reached — evicting LRU user', lru.userId)
    await stopInstance(lru.userId)
  }

  const port = allocPort()
  if (port === null) throw new Error('no free ports')
  usedPorts.add(port)
  const egressBase = port + 1000 // 19000+ — loopback-only, вне диапазона инстансов
  const egress = await createUserEgress(userId, egressBase)
  const egressPort = egress.port

  ensureUserHome(userId)
  const sessionId = crypto.randomUUID()
  const home = userHome(userId)
  // ТЗ-284 (аудит ИБ C-2): строгий whitelist env — дочерний dsh НЕ наследует
  // секреты диспетчера (TERMINAL_SSO_SECRET, служебные токены). В user land
  // попадают только не-секретные идентификаторы сессии; PULSE-* вызовы идут
  // через egress-прокси диспетчера (инъекция svc-токена вне досягаемости агента).
  const childEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: home,
    DSH_HOME: home,
    PULSE_USER_ID: userId,
    PULSE_SESSION_ID: sessionId,
    PULSE_REPORTS_URL: `http://127.0.0.1:${egressPort}/reports`,
    PULSE_MARKET_BASE: `http://127.0.0.1:${egressPort}/market`,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS || '',
  }
  const child = spawn(DSH_BIN, ['--profile', PROFILE, '--port', String(port), '--no-open'], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    uid: INSTANCE_UID,
    gid: INSTANCE_GID,
  })

  // Маркер сессии в дом: при перезапуске диспетчера все инстансы умирают
  // вместе с контейнером (stopInstance не вызывается) — по маркерам закрываем их сессии.
  try { fs.writeFileSync(path.join(home, '.pulse-session'), sessionId, { mode: 0o600 }) } catch { /* ok */ }
  const instance = {
    userId, port, child, token: null, ready: false, sessionId,
    lastActivity: Date.now(),
    closeEgress: egress.close,
  }
  instances.set(userId, instance)

  let stdoutBuf = ''
  child.stdout.on('data', (chunk) => {
    stdoutBuf = (stdoutBuf + chunk.toString()).slice(-4096)
    const m = TOKEN_LINE.exec(stdoutBuf)
    if (m && !instance.token) {
      instance.token = m[1].trim()
      instance.ready = true
      log('instance ready for', userId, 'on port', port)
      void postSessionStart(userId, sessionId)
    }
  })
  child.stderr.on('data', (chunk) => {
    const line = chunk.toString().trim()
    if (line) console.error('[dsh:' + userId.slice(0, 8) + ']', line.slice(0, 300))
  })
  child.on('exit', (code) => {
    log('instance exited for', userId, 'code', code)
    instances.delete(userId)
    usedPorts.delete(port)
  })

  // Ждём бут-токен (Web-хост dsh слушает loopback)
  const deadline = Date.now() + SPAWN_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (instance.ready) break
    await new Promise((r) => setTimeout(r, 250))
  }
  if (!instance.ready) {
    await stopInstance(userId)
    throw new Error('instance spawn timeout')
  }
  // Готовность UI: index должен содержать script-тег client-modules (иначе GUI
  // падает с «Failed to load plugins» — гонка композиции плагинов на первом буте
  // свежего дома). Поллим до UI_READY_TIMEOUT_MS; не дождались — инстанс всё же
  // отдаём (ошибка видна в GUI и лечится рефрешем), но в логе пометка.
  const uiDeadline = Date.now() + UI_READY_TIMEOUT_MS
  let uiOk = false
  while (Date.now() < uiDeadline) {
    uiOk = await probeUiReady(port, instance.token)
    if (uiOk) break
    await new Promise((r) => setTimeout(r, 1000))
  }
  log('ui ready for', userId, '=', uiOk)
  return instance
}

/** index инстанса с бут-токеном: есть ли script-тег клиент-модулей. */
async function probeUiReady(port, token) {
  const jar = new Map()
  const get = (path) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }, timeout: 4000 }, (res) => {
      for (const sc of res.headers['set-cookie'] || []) {
        const [pair] = sc.split(';'); const i = pair.indexOf('='); jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
      }
      let body = ''; res.on('data', (c) => (body += c)); res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
  try {
    const first = await get(`/?token=${token}`)
    if (!first) return false
    const second = await get('/')
    return Boolean(second && second.body.includes('dsh-client-modules/client.js'))
  } catch {
    return false
  }
}

/** Системное закрытие сессии (silent): TTL/эвикция/ревокация гасят инстанс —
 * завершаем его сессию в PULSE, чтобы плашка «выполняется» не висела вечно. */
function postSessionEnd(instance) {
  const token = serviceToken()
  if (!token || !instance.sessionId) return
  void fetch(`${PULSE_API}/api/hedge-fund/reports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      session_id: instance.sessionId,
      user_id: instance.userId,
      status: 'completed',
      summary: 'Сессия завершена',
      silent: true,
    }),
  }).catch(() => {})
}

async function stopInstance(userId) {
  const instance = instances.get(userId)
  if (!instance) return
  instances.delete(userId)
  if (typeof instance.closeEgress === 'function') {
    try { await instance.closeEgress() } catch { /* ок */ }
  }
  usedPorts.delete(instance.port)
  postSessionEnd(instance)
  try { fs.rmSync(path.join(userHome(userId), '.pulse-session'), { force: true }) } catch { /* ok */ }
  instance.child.kill('SIGTERM')
  setTimeout(() => {
    try { instance.child.kill('SIGKILL') } catch { /* уже умер */ }
  }, 10_000).unref()
}

// M-1: периодическая перепроверка тарифа ai_fund активных сессий (окно ≤10 мин)
setInterval(async () => {
  const token = serviceToken()
  if (!token || instances.size === 0) return
  for (const userId of [...instances.keys()]) {
    try {
      const res = await fetch(`${PULSE_API}/api/hedge-fund/user-feature?user_id=${encodeURIComponent(userId)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.ai_fund === false) {
        warn('tariff revoked for', userId, '— killing session + instance')
        for (const [sid, s2] of sessions) if (s2.userId === userId) sessions.delete(sid)
        await stopInstance(userId)
      }
    } catch { /* сеть недоступна — пропускаем цикл */ }
  }
}, 10 * 60 * 1000).unref()

// Периодический сборщик простоя, протухших кук и использованных jti
setInterval(() => {
  const now = Date.now()
  for (const instance of [...instances.values()]) {
    if (now - instance.lastActivity > IDLE_TTL_MS) {
      log('idle TTL reached for', instance.userId)
      void stopInstance(instance.userId)
    }
  }
  for (const [id, s] of sessions) {
    if (s.expiresAt < now) sessions.delete(id)
  }
  for (const [jti, exp] of usedJtis) {
    if (exp < now) usedJtis.delete(jti)
  }
  for (const [uid2, arr] of launchHits) {
    const fresh = arr.filter((t) => now - t < LAUNCH_WINDOW_MS)
    if (fresh.length === 0) launchHits.delete(uid2)
    else launchHits.set(uid2, fresh)
  }
}, 60_000).unref()

// ── Прокси ─────────────────────────────────────────────────────────────────

function stripDispatcherCookie(headers) {
  if (typeof headers.cookie === 'string') {
    headers.cookie = headers.cookie
      .split(';')
      .map((c) => c.trim())
      .filter((c) => c && !c.startsWith(`${COOKIE_NAME}=`))
      .join('; ')
  }
  return headers
}

function proxyTo(instance, req, res, targetPath) {
  const headers = stripDispatcherCookie({ ...req.headers })
  delete headers.host
  const target = http.request(
    { host: '127.0.0.1', port: instance.port, path: targetPath, method: req.method, headers },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers)
      upRes.pipe(res)
    }
  )
  target.on('error', (err) => {
    warn('proxy error for', instance.userId, err.message)
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('terminal instance unavailable')
  })
  req.pipe(target)
}

function waitingPage(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>ИИ хедж-фонд</title>
<meta http-equiv="refresh" content="3"><style>body{background:#0b0f14;color:#dbe4ee;font-family:system-ui;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}</style></head>
<body><div style="text-align:center"><div style="font-size:18px;margin-bottom:8px">Запускаем ваш терминал…</div>
<div style="color:#7d8fa3;font-size:13px">Персональный контур создаётся, это займёт несколько секунд. Страница обновится сама.</div></div></body></html>`)
}

function unauthorized(res) {
  res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('401 — откройте терминал из PULSE (кнопка «Открыть терминал» на странице «ИИ хедж-фонд»)')
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

    if (url.pathname === '/healthz') {
      // L-1: только приватные источники (Caddy/gateway/loopback) — не раскрываем
      // число инстансов публично. Публичный клиент идёт через Caddy и несёт
      // публичный X-Forwarded-For — таким не отвечаем.
      const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
      const remote = req.socket.remoteAddress || ''
      const privateish = /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|::1|fd)/.test(remote) || /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(xf)
      if (!privateish) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, instances: instances.size }))
      return
    }

    // SSO-вход: /?launch=<jwt>
    const launch = url.searchParams.get('launch')
    if (launch) {
      const claims = verifyLaunchJwt(launch)
      if (!claims) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('401 — недействительный или просроченный launch-токен')
        return
      }
      // L-1: per-user rate-limit на launch
      const nowHit = Date.now()
      const hits = (launchHits.get(claims.sub) || []).filter((t) => nowHit - t < LAUNCH_WINDOW_MS)
      if (hits.length >= LAUNCH_MAX_PER_WINDOW) {
        res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('429 — слишком много запусков, попробуйте позже')
        return
      }
      hits.push(nowHit)
      launchHits.set(claims.sub, hits)
      try {
        const instance = await startInstance(claims.sub)
        const sid = createSession(claims.sub)
        res.writeHead(302, {
          'set-cookie': `${COOKIE_NAME}=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(COOKIE_TTL_MS / 1000)}`,
          location: `/?token=${encodeURIComponent(instance.token || '')}`,
        })
        res.end()
      } catch (err) {
        warn('startInstance failed:', err && err.message)
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('503 — не удалось запустить терминал, попробуйте ещё раз')
      }
      return
    }

    const userId = sessionUser(req)
    if (!userId) {
      unauthorized(res)
      return
    }

    let instance = instances.get(userId)
    if (!instance) {
      // Инстанс убит по TTL — пересоздаём (кука жива)
      try {
        instance = await startInstance(userId)
      } catch (err) {
        warn('restart failed:', err && err.message)
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('503 — не удалось перезапустить терминал')
        return
      }
    }
    instance.lastActivity = Date.now()

    if (!instance.ready) {
      waitingPage(res)
      return
    }

    // ВАЖНО: сырой req.url, без URL-парсинга/пересериализации — иначе combo-пути
    // вида /plugins/??a,b/client.js&rev=… перекодируются и dsh ответит 404
    // («Failed to load plugins» в GUI).
    proxyTo(instance, req, res, req.url || '/')
  } catch (err) {
    warn('unhandled:', err && err.message)
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('500')
  }
})

// WebSocket-апгрейд: туннелируем сырые сокеты в инстанс
server.on('upgrade', (req, socket, head) => {
  const userId = sessionUser(req)
  if (!userId) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }
  const instance = instances.get(userId)
  if (!instance || !instance.ready) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
    socket.destroy()
    return
  }
  instance.lastActivity = Date.now()
  const headers = stripDispatcherCookie({ ...req.headers, host: `127.0.0.1:${instance.port}` })
  const target = http.request({ host: '127.0.0.1', port: instance.port, path: req.url, method: req.method, headers })
  target.on('upgrade', (upRes, upSocket, upHead) => {
    socket.write(`HTTP/1.1 ${upRes.statusCode || 101} ${upRes.statusMessage || 'Switching Protocols'}\r\n`)
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (v !== undefined) socket.write(`${k}: ${v}\r\n`)
    }
    socket.write('\r\n')
    if (upHead && upHead.length) socket.write(upHead)
    socket.pipe(upSocket).pipe(socket)
  })
  target.on('error', () => socket.destroy())
  target.end()
  void head
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  // Образ собирался с тестами, оставившими /root/.dsh: без удаления каждый
  // per-user инстанс «мигрировал» бы наследие сборки в свой дом (дубли seed-данных
  // + гонка file-lock на старте). Контейнер локален — удаление безопасно.
  try { fs.rmSync('/root/.dsh', { recursive: true, force: true }) } catch { /* нет такого — ок */ }
  // Перезапуск контейнера убил все инстансы без stopInstance — закрываем их
  // сессии по маркерам (silent), чтобы «выполняется…» не висело до lazy-expire.
  try {
    for (const entry of fs.readdirSync(USERS_ROOT)) {
      if (entry.startsWith('.')) continue
      const marker = path.join(USERS_ROOT, entry, '.pulse-session')
      if (!fs.existsSync(marker)) continue
      const sessionId = fs.readFileSync(marker, 'utf8').trim()
      if (sessionId) postSessionEnd({ userId: entry, sessionId })
      try { fs.rmSync(marker, { force: true }) } catch { /* ok */ }
      log('closed orphaned session for', entry)
    }
  } catch { /* ok */ }
  // Миграция существующих домов (аудит ИБ C-1/H-1): вычистить svc-креды из
  // per-home .credentials.yaml (оставить только DeepSeek) и закрыть права дома.
  try {
    const dsk = deepSeekKey()
    for (const entry of fs.readdirSync(USERS_ROOT)) {
      if (entry.startsWith('.')) continue
      const home = path.join(USERS_ROOT, entry)
      const cred = path.join(home, '.credentials.yaml')
      try { fs.chmodSync(home, 0o700) } catch { /* ok */ }
      try { chownTree(home, INSTANCE_UID, INSTANCE_GID) } catch { /* ok */ }
      if (fs.existsSync(cred)) {
        const raw = fs.readFileSync(cred, 'utf8')
        if (raw.includes('PULSE_API_TOKEN')) {
          // M-3: scrub БЕЗУСЛОВЕН — даже если ключ DeepSeek недоступен, svc-токен удаляем
          const next = dsk
            ? `version: 1\nrefs:\n  # Только LLM-ключ. PULSE-сервисный токен НЕ выдаётся (egress-прокси диспетчера).\n  DEEPSEEK_API_KEY: "${dsk}"\n`
            : 'version: 1\nrefs: {}\n'
          fs.writeFileSync(cred, next, { mode: 0o600 })
          try { fs.chownSync(cred, INSTANCE_UID, INSTANCE_GID) } catch { /* ok */ }
          log('scrubbed svc credentials from home', entry)
        }
      }
    }
  } catch { /* users root может отсутствовать */ }
  log(`listening on ${LISTEN_HOST}:${LISTEN_PORT}`)
  log(`users root: ${USERS_ROOT}, template: ${TEMPLATE_HOME}, profile: ${PROFILE}`)
  log(`sso secret: ${SSO_SECRET ? 'configured' : 'MISSING — /?launch will 401'}`)
})
