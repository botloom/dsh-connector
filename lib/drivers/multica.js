/**
 * Multica 驱动：把「派给我的任务」当成一种连接。
 *
 * 只读你个人的 issue（assignee = 你自己），不碰派给 AI 智能体的任务。
 * 认证用 Multica 的 Personal Access Token（mul_…，在 Multica 设置里生成），
 * 也可以直接复用本机 `multica` CLI 已登录的 ~/.multica/config.json。
 *
 * 默认**只读**：改状态、写评论要连接显式 allowWrite: true。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { clampNumber, pickNumber, pickString, requestJson, errorMessage, safeUrl } from '../driver-kit.js'
import { readSecretValue } from '../secret.js'
import { truncate } from '../format.js'

const LABEL = 'Multica'

/** 读本机 CLI 的登录配置，作为 baseUrl / token / workspaceId 的兜底。 */
function localCliConfig() {
  try {
    const file = join(homedir(), '.multica', 'config.json')
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function baseOf(conn) {
  const text = pickString(conn.baseUrl) ?? pickString(localCliConfig()?.app_url) ?? pickString(localCliConfig()?.server_url)
  if (text === undefined) throw new Error(`连接 ${conn.name} 缺少 baseUrl`)
  return text.replace(/\/+$/, '')
}

function tokenOf(conn) {
  const token = readSecretValue(conn, 'token')
  if (token !== undefined) return token
  const fallback = pickString(localCliConfig()?.token)
  if (fallback !== undefined) return fallback
  throw new Error(`连接 ${conn.name} 缺少 token：填 Multica 的访问令牌，或先用 multica login 登录本机 CLI`)
}

function workspaceOf(conn) {
  const id = pickString(conn.workspaceId) ?? pickString(localCliConfig()?.workspace_id)
  if (id === undefined) throw new Error(`连接 ${conn.name} 缺少 workspaceId（工作空间）`)
  return id
}

function timeoutOf(conn, opts) {
  return clampNumber(conn?.timeoutMs ?? opts?.timeoutMs, 1000, 120000, 20000)
}

async function api(conn, path, options = {}, opts) {
  const url = `${baseOf(conn)}${path}`
  const response = await requestJson(url, {
    timeoutMs: timeoutOf(conn, opts),
    ...options,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${tokenOf(conn)}`,
      ...(options.headers ?? {}),
    },
  })
  if (response.ok) return response
  throw new Error(
    `Multica ${response.status}${response.statusText ? ` ${response.statusText}` : ''} · ${safeUrl(url)}：${
      truncate(response.text.trim(), 300) || '(空响应)'
    }`,
  )
}

/** 我是谁：缓存 5 分钟，避免每次列表都打一次 /api/me。 */
const meCache = new Map()

async function meOf(conn, opts) {
  const key = `${baseOf(conn)}|${tokenOf(conn).slice(0, 8)}`
  const hit = meCache.get(key)
  if (hit !== undefined && Date.now() - hit.at < 300000) return hit.me
  const response = await api(conn, '/api/me', { method: 'GET' }, opts)
  const me = response.json ?? {}
  meCache.set(key, { me, at: Date.now() })
  return me
}

function stateLabel(issue) {
  const name = pickString(issue?.status_name)
  return name ?? pickString(issue?.status) ?? '未知'
}

function lineOf(issue) {
  const due = pickString(issue?.due_date)
  const priority = pickString(issue?.priority)
  const bits = [stateLabel(issue)]
  if (priority !== undefined && priority !== 'none') bits.push(`优先级 ${priority}`)
  if (due !== undefined) bits.push(`截止 ${due.slice(0, 10)}`)
  return `${truncate(`${issue?.title ?? ''}`, 60)} · ${bits.join(' · ')}`
}

/** GET /api/issues 返回 {has_more, issues:[…]}；这里翻页直到拿够或没有更多。 */
async function fetchIssues(conn, query, opts) {
  const issues = []
  const pageSize = 100
  for (let offset = 0; offset < 500; offset += pageSize) {
    const params = new URLSearchParams({ ...query, limit: String(pageSize), offset: String(offset) })
    const response = await api(conn, `/api/issues?${params.toString()}`, { method: 'GET' }, opts)
    const page = response.json ?? {}
    const batch = Array.isArray(page.issues) ? page.issues : []
    issues.push(...batch)
    if (page.has_more !== true || batch.length < pageSize) break
  }
  return issues
}

async function mineAction(conn, args, opts) {
  const me = await meOf(conn, opts)
  if (pickString(me?.id) === undefined) throw new Error('拿不到当前用户信息：令牌可能无效')
  const includeClosed = args?.includeClosed === true
  const issues = await fetchIssues(conn, { workspace_id: workspaceOf(conn) }, opts)
  const open = issues.filter((issue) => {
    if (issue.assignee_type !== 'member' || issue.assignee_id !== me.id) return false
    if (includeClosed) return true
    return issue.status_category !== 'done' && issue.status_category !== 'cancelled'
  })
  open.sort((a, b) => `${b.updated_at}`.localeCompare(`${a.updated_at}`))
  if (open.length === 0) {
    return { text: `没有派给你的${includeClosed ? '' : '未完成'}任务（工作空间里共 ${issues.length} 条 issue）。`, meta: { issues: [] } }
  }
  return {
    text: `派给你的${includeClosed ? '' : '未完成'}任务 ${open.length} 条：\n${open
      .map((issue) => `${issue.identifier}  ${lineOf(issue)}`)
      .join('\n')}`,
    meta: { issues: open },
  }
}

async function issueAction(conn, args, opts) {
  const id = pickString(args?.issue)
  if (id === undefined) throw new Error('issue 不能为空（XYE-498 或完整 UUID）')
  const response = await api(conn, `/api/issues/${encodeURIComponent(id)}?workspace_id=${workspaceOf(conn)}`, { method: 'GET' }, opts)
  const issue = response.json?.issue ?? response.json ?? {}
  const description = `${issue.description ?? ''}`.trim()
  const comments = await listComments(conn, id, opts).catch(() => [])
  const parts = [
    `${issue.identifier ?? id}  ${issue.title ?? ''}`,
    `状态：${stateLabel(issue)}${pickString(issue.due_date) ? ` · 截止 ${issue.due_date.slice(0, 10)}` : ''}`,
    '',
    truncate(description, 3000) || '(无描述)',
  ]
  if (comments.length > 0) {
    parts.push('', `最近评论（${comments.length} 条）：`)
    for (const comment of comments.slice(-5)) {
      parts.push(`· ${truncate(`${comment.author ?? comment.author_name ?? ''}：${comment.content ?? ''}`.replace(/^\s*：/, ''), 300)}`)
    }
  }
  return { text: parts.join('\n'), meta: { issue } }
}

async function listComments(conn, issueId, opts) {
  const response = await api(
    conn,
    `/api/issues/${encodeURIComponent(issueId)}/comments?workspace_id=${workspaceOf(conn)}`,
    { method: 'GET' },
    opts,
  )
  const payload = response.json
  if (Array.isArray(payload)) return payload
  if (Array.isArray(payload?.comments)) return payload.comments
  return []
}

async function commentAction(conn, args, opts) {
  if (conn.allowWrite !== true) {
    throw new Error(`拒绝写评论：连接 ${conn.name} 是只读的。确需写入时把连接配置改成 allowWrite: true。`)
  }
  const issue = pickString(args?.issue)
  const content = typeof args?.content === 'string' ? args.content : ''
  if (issue === undefined) throw new Error('issue 不能为空')
  if (content.trim() === '') throw new Error('content 不能为空')
  const response = await api(
    conn,
    `/api/issues/${encodeURIComponent(issue)}/comments?workspace_id=${workspaceOf(conn)}`,
    { method: 'POST', body: { content } },
    opts,
  )
  return { text: `已把评论写到 ${issue}。`, meta: { issue, response: response.json } }
}

async function setStatusAction(conn, args, opts) {
  if (conn.allowWrite !== true) {
    throw new Error(`拒绝改状态：连接 ${conn.name} 是只读的。确需修改时把连接配置改成 allowWrite: true。`)
  }
  const issue = pickString(args?.issue)
  const status = pickString(args?.status)
  if (issue === undefined) throw new Error('issue 不能为空')
  if (status === undefined) throw new Error('status 不能为空（如 todo / in_progress / in_review / done）')
  // Multica 的 issue 更新用 PUT（PATCH 返回 405）
  const response = await api(
    conn,
    `/api/issues/${encodeURIComponent(issue)}?workspace_id=${workspaceOf(conn)}`,
    { method: 'PUT', body: { status } },
    opts,
  )
  return { text: `已把 ${issue} 的状态改成 ${status}。`, meta: { issue, response: response.json } }
}

async function statusesAction(conn, args, opts) {
  const response = await api(conn, `/api/issue-statuses?workspace_id=${workspaceOf(conn)}`, { method: 'GET' }, opts)
  const statuses = Array.isArray(response.json?.statuses) ? response.json.statuses : []
  if (statuses.length === 0) return { text: '没有拿到工作流状态目录' }
  return {
    text: statuses.map((item) => `${item.key}  ${item.name}  (${item.category})`).join('\n'),
    meta: { statuses },
  }
}

/** 发给我的通知（inbox）：这是「有人给我派活/评论我」的直接信号。 */
async function inboxAction(conn, args, opts) {
  const response = await api(conn, `/api/inbox?workspace_id=${workspaceOf(conn)}`, { method: 'GET' }, opts)
  const payload = response.json
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.notifications) ? payload.notifications : []
  const unreadOnly = args?.unread === true
  const list = unreadOnly ? items.filter((item) => item.read !== true) : items
  if (list.length === 0) return { text: '收件箱是空的。', meta: { items: [] } }
  return {
    text: list
      .map((item) => `${item.read === true ? '已读' : '未读'}  ${item.type ?? ''}  ${item.issue_identifier ?? ''}  ${truncate(`${item.title ?? ''}`, 60)}`)
      .join('\n'),
    meta: { items: list },
  }
}

export default {
  kind: 'multica',
  label: LABEL,
  category: 'agent',
  aliases: ['xiaoyuer'],
  fields: [
    { name: 'baseUrl', label: '服务地址', type: 'text', placeholder: 'https://xiaoyuer.trs.cn' },
    { name: 'token', label: '访问令牌', type: 'password', hint: 'Multica 设置里生成的 mul_ 令牌；留空则用本机 multica CLI 已登录的凭据' },
    { name: 'tokenEnv', label: '令牌环境变量', type: 'text' },
    { name: 'workspaceId', label: '工作空间 ID', type: 'text', placeholder: '554cfd91-…' },
    {
      name: 'routes',
      label: '会话路由',
      type: 'routes',
      hint: '只有列在这里的会话才会接收 Multica 任务；勾第一列表示默认会话。',
    },
    {
      name: 'pollMs',
      label: '轮询间隔（毫秒）',
      type: 'number',
      placeholder: '60000',
      hint: '后台每隔多久查一次派给你的新任务',
    },
    { name: 'allowWrite', label: '允许写评论 / 改状态', type: 'boolean' },
    { name: 'timeoutMs', label: '超时（毫秒）', type: 'number' },
  ],
  secretFields: ['token'],
  actions: [
    { id: 'mine', label: '派给我的任务', primary: true, params: [{ name: 'includeClosed', label: '含已完成', type: 'boolean' }] },
    { id: 'inbox', label: '我的通知', params: [{ name: 'unread', label: '只看未读', type: 'boolean' }] },
    { id: 'issue', label: '任务详情', params: [{ name: 'issue', label: '任务编号', type: 'text', required: true }] },
    { id: 'statuses', label: '状态目录', params: [] },
    {
      id: 'comment',
      label: '写评论',
      params: [
        { name: 'issue', label: '任务编号', type: 'text', required: true },
        { name: 'content', label: '评论内容', type: 'textarea', required: true },
      ],
    },
    {
      id: 'status',
      label: '改状态',
      params: [
        { name: 'issue', label: '任务编号', type: 'text', required: true },
        { name: 'status', label: '目标状态', type: 'text', required: true, placeholder: 'in_progress / in_review / done' },
      ],
    },
  ],

  validate(conn) {
    return {
      ...conn,
      baseUrl: pickString(conn.baseUrl) ?? '',
      workspaceId: pickString(conn.workspaceId) ?? '',
      pollMs: clampNumber(pickNumber(conn.pollMs), 10000, 3600000, 60000),
      allowWrite: conn.allowWrite === true,
    }
  },

  async probe(conn, opts) {
    const startedAt = Date.now()
    const me = await meOf(conn, opts)
    const name = pickString(me?.name) ?? pickString(me?.email) ?? '未知用户'
    return {
      detail: `${LABEL} ${baseOf(conn)} · 已登录为 ${name}`,
      elapsedMs: Date.now() - startedAt,
    }
  },

  async call(conn, action, args, opts) {
    if (action === 'mine') return mineAction(conn, args, opts)
    if (action === 'inbox') return inboxAction(conn, args, opts)
    if (action === 'issue') return issueAction(conn, args, opts)
    if (action === 'statuses') return statusesAction(conn, args, opts)
    if (action === 'comment') return commentAction(conn, args, opts)
    if (action === 'status') return setStatusAction(conn, args, opts)
    throw new Error(`${LABEL} 连接 ${conn.name} 不支持动作「${action}」，可用：mine / inbox / issue / statuses / comment / status`)
  },

  describe(conn) {
    return `${LABEL} ${baseOf(conn)}${conn.allowWrite === true ? ' 可写' : ' 只读'}`
  },
}

/** 给轮询循环复用：派给我的未完成任务 */
export async function listMyOpenIssues(conn, opts) {
  const me = await meOf(conn, opts)
  if (pickString(me?.id) === undefined) throw new Error('拿不到当前用户信息：令牌可能无效')
  const issues = await fetchIssues(conn, { workspace_id: workspaceOf(conn) }, opts)
  return issues.filter(
    (issue) =>
      issue.assignee_type === 'member' &&
      issue.assignee_id === me.id &&
      issue.status_category !== 'done' &&
      issue.status_cancelled !== true &&
      issue.status_category !== 'cancelled',
  )
}

export { errorMessage }
