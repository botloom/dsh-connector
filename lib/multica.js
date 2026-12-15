/**
 * Multica 任务轮询：把「派给我的新任务」变成右下角弹窗，点一下进会话。
 *
 * 和 DSH 节点的待确认机制同一套思路：
 *   1. 每 pollMs 查一次 Multica，列出派给我的未完成任务
 *   2. 新出现的任务推进事件流（state.multicaEvents），面板弹窗
 *   3. 点「开始」→ 拼成一段任务说明投进指定会话，并把 issue 标成 in_progress
 *   4. 点「忽略」→ 只记在本地，不再弹
 *
 * 只关心 assignee = 我自己的 issue，派给 AI 智能体的任务一律不碰。
 */

import { listMyOpenIssues } from './drivers/multica.js'

/** 把 issue 拼成可以直接丢给模型的说明 */
export function buildTaskPrompt(issue, options = {}) {
  const title = `${issue?.title ?? ''}`.trim()
  const identifier = `${issue?.identifier ?? ''}`.trim()
  const description = `${issue?.description ?? ''}`.trim()
  const due = `${issue?.due_date ?? ''}`.trim()
  const lines = [`【Multica 任务 ${identifier}】${title}`]
  if (due !== '') lines.push(`截止：${due.slice(0, 10)}`)
  if (description !== '') {
    lines.push('', description)
  }
  lines.push('', `（这是派给${options.owner ?? '你'}的任务，做完请回写结果。）`)
  return lines.join('\n')
}

/**
 * @param {object} options
 * @param {object} options.ctx        插件 ctx（用 ctx.get('sessionController') 投递）
 * @param {object} options.connection Multica 连接（含 token/baseUrl/workspaceId）
 * @param {object} options.state      插件 state（写 seen 集合与事件流）
 * @param {object} options.config     { pollMs, sessionId, autoStatus, onPush }
 * @param {Function} options.log
 */
export function startMulticaLoop({ ctx, connection, state, config, log, onEvent }) {
  const pollMs = Math.max(10000, Number(config.pollMs) || 20000)
  // 用 Map 记录状态：taskId -> { state, at, sessionId, error }
  // pending 表示「已弹窗、还没处理」，done / dismissed / failed 表示处理过
  const seen = state.multicaTasks instanceof Map ? state.multicaTasks : new Map()
  state.multicaTasks = seen

  let timer
  let stopped = false
  let busy = false
  let primed = false

  const push = (event) => {
    onEvent?.({ ...event, at: Date.now() })
  }

  async function tick() {
    if (stopped || busy) return
    busy = true
    try {
      const issues = await listMyOpenIssues(connection, {})
      const fresh = issues.filter((issue) => !seen.has(issue.id))

      // 第一次轮询只建基线，不把历史任务全弹出来
      if (!primed) {
        for (const issue of issues) {
          if (!seen.has(issue.id)) seen.set(issue.id, { state: 'baseline', at: Date.now() })
        }
        primed = true
        log('info', `Multica 已接入，当前有 ${issues.length} 条未完成任务（不会重复弹出）`)
        return
      }

      for (const issue of fresh) {
        seen.set(issue.id, { state: 'pending', at: Date.now() })
        push({
          kind: 'task',
          taskId: issue.id,
          identifier: `${issue.identifier ?? ''}`,
          title: `${issue.title ?? ''}`,
          status: `${issue.status ?? ''}`,
          due: `${issue.due_date ?? ''}`,
          description: `${issue.description ?? ''}`,
        })
        log('info', `Multica 新任务：${issue.identifier} ${issue.title}`)
      }

      // 已经消失的任务（被关掉/改派）从 seen 里清掉，下次重新出现还能再弹
      const live = new Set(issues.map((issue) => issue.id))
      for (const [id, entry] of [...seen]) {
        if (live.has(id)) continue
        // 任务已经不在「派给我的未完成」里了（完成或被改派），保留记录供列表展示
        seen.set(id, { ...entry, state: entry.state === 'pending' ? 'closed' : entry.state })
      }
    } catch (error) {
      log('warn', `Multica 轮询失败：${error?.message ?? error}`)
    } finally {
      busy = false
    }
  }

  timer = setInterval(tick, pollMs)
  timer.unref?.()
  void tick()

  const stop = () => {
    stopped = true
    clearInterval(timer)
  }

  const previous = globalThis.__wsconnMulticaStops
  if (Array.isArray(previous)) {
    for (const each of previous.splice(0)) {
      try {
        each()
      } catch {
        /* 忽略 */
      }
    }
  }
  globalThis.__wsconnMulticaStops = [stop]
  return stop
}

/** 把任务投进会话（面板点「开始」时调用） */
export async function deliverTask(ctx, issue, config = {}) {
  const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
  if (controller === undefined) throw new Error('当前 profile 没有 sessionController，无法投递到会话')

  let sessionId = config.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    const list = await controller.list({}, AbortSignal.timeout(10000))
    const items = Array.isArray(list?.items) ? list.items : []
    const candidate = items.find((item) => item.blank !== true && item.agentAvailable === true)
    if (candidate === undefined) throw new Error('没有可用会话，请在 Multica 连接里指定会话')
    sessionId = candidate.sessionId
  }

  await controller.prompt(
    {
      requestId: `multica-${issue.id}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: buildTaskPrompt(issue) }],
    },
    AbortSignal.timeout(15000),
  )
  return { sessionId }
}
