/**
 * 面板接口的调用方校验。
 *
 * 只做两件事，尽量不误伤正常页面：
 * 1. 拒绝来自外网的 Host（只接受本机地址）；
 * 2. 拒绝来自外网的 Origin（防跨站）。
 *
 * 注意：不再强制要求自定义请求头。宿主页面自己发起的同源请求不带 cookie 时
 * 也会应被放行，否则面板拉不到会话/工作区列表。密码安全由「导出默认脱敏」兜底。
 */

function isLocalHost(host) {
  if (typeof host !== 'string') return false
  const name = host.toLowerCase()
  return (
    name === 'localhost' ||
    name === '127.0.0.1' ||
    name === '[::1]' ||
    name === '::1' ||
    name.endsWith('.localhost')
  )
}

/** Origin / Host 只保留主机名，去掉端口。 */
function hostnameOf(value) {
  if (typeof value !== 'string' || value === '') return ''
  const raw = value.replace(/^https?:\/\//i, '')
  const cut = raw.lastIndexOf(':')
  const host = cut > 0 && raw.indexOf(']') < cut ? raw.slice(0, cut) : raw
  return host.toLowerCase()
}

/**
 * 返回 undefined 表示放行，否则返回拒绝原因。
 */
export function rejectReason(req, options = {}) {
  if (options.relaxed === true) return undefined

  const origin = req.headers?.origin
  if (typeof origin === 'string' && origin !== '' && origin !== 'null') {
    const host = hostnameOf(origin)
    if (!isLocalHost(host)) return '拒绝跨站调用：面板接口只接受本机来源'
  }

  const host = hostnameOf(req.headers?.host ?? '')
  if (host !== '' && !isLocalHost(host)) return '拒绝：面板接口只监听本机'

  return undefined
}

export const ACCESS_HEADER = 'x-wsconn'
