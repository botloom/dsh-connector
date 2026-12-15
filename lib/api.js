/**
 * 面板背后的 JSON 接口。
 *
 * 连接是一个扁平池，不再按工作区区分。
 * 查询类接口（/query /redis /ssh /http /databases）和模型工具走同一批
 * 连接器，所以只读/危险命令等限制完全一致。
 * 连接里的 password / token 永远不出现在响应里（只回 hasPassword / hasToken）。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describeConnection, resolveConnection, setPoolResolver } from './config.js'
import { probeConnection } from './connectors/index.js'
import { driverManifests, getDriver } from './drivers/index.js'
import { listDatabases, querySql } from './connectors/sql.js'
import { formatRedisReply, runRedis, splitCommandLine } from './connectors/redis.js'
import { runSsh } from './connectors/ssh.js'
import { runHttp } from './connectors/http.js'
import { applyImport, draftConnection, editConnection, editConfig, exportPayload, redactSecrets } from './store.js'
import { rejectReason } from './access.js'

/** 读宿主的 workspace 注册表，拿到归档会话 id 集合。读不到就当没有归档。 */
function archivedSessionIds(ctx) {
  try {
    const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    if (registry !== undefined && typeof registry.list === 'function') {
      const set = new Set()
      for (const workspace of registry.list() ?? []) {
        for (const sessionId of workspace?.archivedSessionIds ?? []) set.add(sessionId)
      }
      if (set.size > 0) return set
    }
  } catch {
    /* 退回读文件 */
  }
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const raw = readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')
    const parsed = JSON.parse(raw)
    const ids = parsed?.global?.archivedSessionIds
    return new Set(Array.isArray(ids) ? ids : [])
  } catch {
    return new Set()
  }
}


export const API_PREFIX = '/wsconn/api'

const MAX_BODY = 256 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * 回给客户端的连接：按驱动的 secretFields 隐藏密钥字段。
 * 仍然保留 hasPassword / hasToken（旧 UI 在用），另外给出通用的 hasSecrets。
 */
function redact(connection) {
  let driver
  try {
    driver = getDriver(connection.kind)
  } catch {
    driver = undefined
  }
  const secretFields =
    Array.isArray(driver?.secretFields) && driver.secretFields.length > 0
      ? driver.secretFields
      : ['password', 'token']
  const hidden = new Set(secretFields)

  const visible = {}
  for (const [key, value] of Object.entries(connection)) {
    if (!hidden.has(key)) visible[key] = value
  }

  const hasSecrets = {}
  for (const field of hidden) {
    hasSecrets[field] = typeof connection[field] === 'string' && connection[field] !== ''
  }

  return {
    ...visible,
    kindLabel: driver?.label ?? connection.kind,
    endpoint: describeConnection(connection),
    hasPassword: hasSecrets.password === true,
    hasToken: hasSecrets.token === true,
    secretFields: [...hidden],
    hasSecrets,
  }
}

function cell(value) {
  if (value === null || value === undefined) return null
  const type = typeof value
  if (type === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value
  if (type === 'number' || type === 'boolean') return value
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex').slice(0, 64)}`
  try {
    const text = JSON.stringify(value)
    return text.length > 500 ? `${text.slice(0, 500)}…` : text
  } catch {
    return String(value)
  }
}

export function createApiHandler(ctx, state, deps = {}) {
  setPoolResolver((name) => resolveConnection(state.connections, name))
  const timeoutMs = state.defaultTimeoutMs

  /** 面板接口的调用方校验：宿主不会拦插件注册的路由，这里自己拦。 */
  function guard(req, res) {
    const reason = rejectReason(req, { relaxed: deps.relaxedAccess === true })
    if (reason === undefined) return true
    sendJson(res, 401, { error: reason })
    return false
  }

  function connectionOf(body) {
    return resolveConnection(state.connections, body?.name)
  }

  async function handleState(req, res) {
    sendJson(res, 200, {
      connections: state.connections.map(redact),
      timeoutMs: state.defaultTimeoutMs,
      maxRows: state.defaultMaxRows,
      // 驱动清单：UI 用它渲染「新建连接」的类型/表单/控制台动作
      kinds: driverManifests(),
    })
  }

  /**
   * 连通性测试：
   * - { name }                    测已保存的连接
   * - { name, connection }        测表单草稿（未保存即可测）；
   *   同名已保存连接会作为底，空字段不覆盖（密码留空照样能测）。
   */
  async function handleTest(req, res) {
    const body = await readJson(req)

    let connection
    if (body !== null && typeof body.connection === 'object' && body.connection !== null) {
      const wanted = typeof body.name === 'string' ? body.name.trim().toLowerCase() : ''
      const base =
        wanted === ''
          ? undefined
          : state.connections.find((item) => item.name.toLowerCase() === wanted)
      connection = draftConnection(base, body.connection, body.name)
    } else {
      connection = connectionOf(body)
    }

    try {
      const result = await probeConnection(connection, timeoutMs)
      sendJson(res, 200, {
        ok: true,
        name: connection.name,
        detail: result.detail,
        elapsedMs: result.elapsedMs,
      })
    } catch (error) {
      sendJson(res, 200, { ok: false, name: connection.name, error: `${error?.message ?? error}` })
    }
  }

  async function handleConnection(req, res) {
    const body = await readJson(req)
    const message = await editConnection(ctx, {
      action: body.action,
      name: body.name,
      connection: body.connection,
      disabled: body.disabled,
    })
    sendJson(res, 200, { ok: true, message })
  }

  async function handleDatabases(req, res) {
    const body = await readJson(req)
    const connection = connectionOf(body)
    if (connection.kind !== 'postgres' && connection.kind !== 'mysql' && connection.kind !== 'sqlite') {
      throw new Error(`连接 ${connection.name} 不是数据库连接`)
    }
    const list = await listDatabases(connection, { timeoutMs: connection.timeoutMs ?? timeoutMs })
    sendJson(res, 200, { ok: true, kind: list.kind, items: list.items })
  }

  async function handleQuery(req, res) {
    const body = await readJson(req)
    const connection = connectionOf(body)
    const limit = Math.max(1, Math.min(500, Number(body.limit) || state.defaultMaxRows))
    const result = await querySql(
      connection,
      { sql: body.sql, params: body.params, write: body.write === true, database: body.database },
      { timeoutMs: connection.timeoutMs ?? timeoutMs },
    )
    const rows = result.rows.slice(0, limit).map((row) => row.map(cell))
    sendJson(res, 200, {
      ok: true,
      head: result.head,
      columns: result.columns,
      rows,
      rowCount: result.rowCount ?? result.rows.length,
      truncated: result.rows.length > rows.length,
      elapsedMs: result.elapsedMs,
      notice: result.notice ?? null,
    })
  }

  async function handleRedis(req, res) {
    const body = await readJson(req)
    const connection = connectionOf(body)
    const argv = splitCommandLine(body.command ?? '')
    if (argv.length === 0) throw new Error('Redis 命令为空')
    const value = await runRedis(connection, argv, { timeoutMs: connection.timeoutMs ?? timeoutMs })
    sendJson(res, 200, { ok: true, text: formatRedisReply(value) })
  }

  async function handleSsh(req, res) {
    const body = await readJson(req)
    const connection = connectionOf(body)
    const timeout = Math.max(1000, Math.min(120000, Number(body.timeoutMs) || (connection.timeoutMs ?? timeoutMs)))
    const result = await runSsh(connection, body.command ?? '', { timeoutMs: timeout })
    sendJson(res, 200, {
      ok: true,
      stdout: `${result.stdout}`.slice(0, 20000),
      stderr: `${result.stderr}`.slice(0, 8000),
      exitCode: result.exitCode,
      elapsedMs: result.elapsedMs,
    })
  }

  async function handleHttp(req, res) {
    const body = await readJson(req)
    const connection = connectionOf(body)
    if (connection.kind !== 'http') throw new Error(`连接 ${connection.name} 不是 HTTP 连接`)
    const result = await runHttp(
      connection,
      { path: body.path, method: body.method, body: body.body, headers: body.headers },
      { timeoutMs: connection.timeoutMs ?? timeoutMs },
    )
    sendJson(res, 200, {
      ok: true,
      status: result.status,
      statusText: result.statusText,
      url: result.url,
      headers: result.headers,
      body: `${result.body}`.slice(0, 20000),
      elapsedMs: result.elapsedMs,
    })
  }

  /**
   * 统一驱动入口：{ name, action, args } → { ok, text, table?, meta? }。
   * 失败也返回 200 + { ok: false, error }，跟 /test 的风格一致。
   */
  async function handleCall(req, res) {
    try {
      const body = await readJson(req)
      const connection = connectionOf(body)
      const driver = getDriver(connection.kind)
      const requested = typeof body.action === 'string' ? body.action.trim() : ''
      const action =
        requested !== ''
          ? requested
          : (driver.actions.find((item) => item.primary)?.id ?? driver.actions[0]?.id ?? '')
      const callArgs = body.args === undefined || body.args === null ? {} : body.args
      const options = {
        timeoutMs: connection.timeoutMs ?? timeoutMs,
        maxRows: state.defaultMaxRows,
      }

      const result =
        action === '' && typeof driver.callArgs === 'function'
          ? await driver.callArgs(connection, callArgs, options)
          : await driver.call(connection, action, callArgs, options)

      const payload = { ok: true, name: connection.name, action, text: result.text }
      if (result.table !== undefined) payload.table = result.table
      if (result.meta !== undefined) payload.meta = result.meta
      sendJson(res, 200, payload)
    } catch (error) {
      sendJson(res, 200, { ok: false, error: `${error?.message ?? error}` })
    }
  }

  return async function handler(req, res) {
    if (!guard(req, res)) return
    const url = new URL(req.url ?? '/', 'http://localhost')
    const route = url.pathname.startsWith(API_PREFIX)
      ? url.pathname.slice(API_PREFIX.length) || '/'
      : url.pathname

    try {
      if (req.method === 'GET' && route === '/state') {
        await handleState(req, res)
        return
      }
      if (req.method === 'POST' && route === '/test') {
        await handleTest(req, res)
        return
      }
      if (req.method === 'POST' && route === '/connection') {
        await handleConnection(req, res)
        return
      }
      if (route === '/peer/inbox' && req.method === 'GET') {
        if (typeof deps.peerOps !== 'function') throw new Error('当前 profile 没有配置跨机节点')
        sendJson(res, 200, await deps.peerOps('inbox'))
        return
      }
      if (route === '/peer/accept' && req.method === 'POST') {
        if (typeof deps.peerOps !== 'function') throw new Error('当前 profile 没有配置跨机节点')
        const body = await readJson(req)
        sendJson(res, 200, await deps.peerOps('accept', body))
        return
      }
      if (route === '/peer/reject' && req.method === 'POST') {
        if (typeof deps.peerOps !== 'function') throw new Error('当前 profile 没有配置跨机节点')
        const body = await readJson(req)
        sendJson(res, 200, await deps.peerOps('reject', body))
        return
      }
      if (req.method === 'GET' && route === '/peers') {
        if (typeof deps.peerSnapshot !== 'function') {
          sendJson(res, 200, { ok: false, error: '当前 profile 没有配置跨机节点' })
          return
        }
        sendJson(res, 200, await deps.peerSnapshot())
        return
      }
      if (req.method === 'GET' && route === '/multica/events') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0
        const all = Array.isArray(state.multicaEvents) ? state.multicaEvents : []
        sendJson(res, 200, {
          events: all.filter((event) => event.id > since),
          cursor: all.length > 0 ? all[all.length - 1].id : since,
        })
        return
      }
      if (req.method === 'GET' && route === '/multica/tasks') {
        if (typeof deps.multicaTasks !== 'function') throw new Error('当前 profile 没有配置 Multica')
        sendJson(res, 200, await deps.multicaTasks())
        return
      }
      if (req.method === 'GET' && route === '/multica/detail') {
        if (typeof deps.multicaDetail !== 'function') throw new Error('当前 profile 没有配置 Multica')
        sendJson(res, 200, await deps.multicaDetail(url.searchParams.get('taskId') ?? ''))
        return
      }
      if (req.method === 'POST' && route === '/multica/open') {
        if (typeof deps.multicaOpen !== 'function') throw new Error('当前 profile 没有配置 Multica')
        const body = await readJson(req)
        sendJson(res, 200, await deps.multicaOpen(body))
        return
      }
      if (req.method === 'POST' && route === '/multica/dismiss') {
        if (typeof deps.multicaDismiss !== 'function') throw new Error('当前 profile 没有配置 Multica')
        const body = await readJson(req)
        sendJson(res, 200, await deps.multicaDismiss(body))
        return
      }
      if (req.method === 'GET' && route === '/workspaces') {
        const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
        const list = registry !== undefined && typeof registry.list === 'function' ? registry.list() : []
        const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        const countByPath = new Map()
        if (controller !== undefined) {
          try {
            const value = await controller.list({}, AbortSignal.timeout(10000))
            for (const item of value?.items ?? []) {
              const path = `${item?.cwd ?? ''}`
              if (path === '') continue
              countByPath.set(path, (countByPath.get(path) ?? 0) + 1)
            }
          } catch {
            /* 统计失败不影响工作区列表 */
          }
        }
        sendJson(res, 200, {
          workspaces: (list ?? []).map((workspace) => ({
            id: `${workspace?.id ?? ''}`,
            path: `${workspace?.path ?? ''}`,
            title: `${workspace?.title ?? workspace?.name ?? workspace?.path ?? ''}`,
            sessions: countByPath.get(`${workspace?.path ?? ''}`) ?? 0,
          })),
        })
        return
      }
      if (req.method === 'POST' && route === '/sessions/create') {
        const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        if (controller === undefined) throw new Error('当前 profile 没有 sessionController')
        const body = await readJson(req)
        const cwd = typeof body?.cwd === 'string' ? body.cwd.trim() : ''
        if (cwd === '') throw new Error('cwd 不能为空')
        const value = await controller.create({ cwd }, AbortSignal.timeout(15000))
        const sessionId = `${value?.sessionId ?? ''}`
        if (sessionId === '') throw new Error('创建会话失败：没有返回 sessionId')
        sendJson(res, 200, { ok: true, sessionId, cwd, title: typeof body?.title === 'string' ? body.title : '' })
        return
      }
      if (req.method === 'GET' && route === '/debug/ping') {
        sendJson(res, 200, {
          ok: true,
          profile: `${process.env.DSH_PROFILE ?? ''}`,
          hasController: typeof ctx.get === 'function' ? ctx.get('sessionController') !== undefined : false,
          hasRegistry: typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') !== undefined : false,
        })
        return
      }
      if (req.method === 'GET' && route === '/sessions') {
        const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        if (controller === undefined) throw new Error('当前 profile 没有 sessionController')
        const list = await controller.list({}, AbortSignal.timeout(10000))
        const items = Array.isArray(list?.items) ? list.items : []
        const archived = archivedSessionIds(ctx)
        const includeArchived = url.searchParams.get('includeArchived') === '1'
        const keyword = (url.searchParams.get('q') ?? '').trim().toLowerCase()
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 200) || 200, 1), 500)

        const rows = items
          .map((item) => ({
            sessionId: item.sessionId,
            updatedAt: item.updatedAt,
            blank: item.blank === true,
            running: item.running === true,
            archived: archived.has(item.sessionId),
            title: `${item.projections?.values?.title ?? ''}`,
            cwd: `${item.projections?.values?.workingDirectory ?? ''}`,
            workspaceId: `${item.workspaceId ?? ''}`,
          }))
          .filter((row) => includeArchived || row.archived !== true)
          .filter((row) => keyword === '' || `${row.title} ${row.sessionId} ${row.cwd}`.toLowerCase().includes(keyword))
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          .slice(0, limit)

        sendJson(res, 200, { sessions: rows, archived: [...archived].length })
        return
      }
      if (req.method === 'GET' && route === '/peer/events') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0
        const all = Array.isArray(state.peerEvents) ? state.peerEvents : []
        const events = all.filter((event) => event.id > since)
        sendJson(res, 200, { events, cursor: all.length > 0 ? all[all.length - 1].id : since })
        return
      }
      if (req.method === 'GET' && route === '/export') {
        // 默认不返回密码：要带密码必须显式 includeSecrets=1
        const payload = exportPayload(state)
        const includeSecrets = url.searchParams.get('includeSecrets') === '1'
        sendJson(res, 200, includeSecrets ? payload : redactSecrets(payload))
        return
      }
      if (req.method === 'POST' && route === '/import') {
        const body = await readJson(req)
        const mode = body?.mode === 'replace' ? 'replace' : 'merge'
        const result = await editConfig(ctx, (current) => applyImport(current, body, mode))
        sendJson(res, 200, { ok: true, added: result.added, updated: result.updated, errors: result.errors })
        return
      }
      if (req.method === 'POST' && route === '/databases') {
        await handleDatabases(req, res)
        return
      }
      if (req.method === 'POST' && route === '/query') {
        await handleQuery(req, res)
        return
      }
      if (req.method === 'POST' && route === '/redis') {
        await handleRedis(req, res)
        return
      }
      if (req.method === 'POST' && route === '/ssh') {
        await handleSsh(req, res)
        return
      }
      if (req.method === 'POST' && route === '/http') {
        await handleHttp(req, res)
        return
      }
      if (req.method === 'POST' && route === '/call') {
        await handleCall(req, res)
        return
      }
      sendJson(res, 404, { error: `未知接口 ${req.method} ${url.pathname}` })
    } catch (error) {
      sendJson(res, 400, { error: `${error?.message ?? error}` })
    }
  }
}
