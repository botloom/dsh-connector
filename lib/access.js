/**
 * 面板接口的调用方校验。
 *
 * 新版宿主的 web server 不拦插件自己注册的前缀路由（内置 /api/* 会 401，插件路由裸奔），
 * 结果本机任何进程都能读连接清单，`/export` 更是直接吐出明文密码。
 * 这里自己做一层门：
 *
 * 1. 必须带自定义请求头（浏览器跨域要先过 CORS 预检，而本路由不做预检放行）；
 * 2. Origin 必须是本机来源；
 * 3. 带上宿主会话 cookie 时直接放行（说明是从已登录的 DSH 页面调过来的）。
 *
 * 判定是「放宽容错」的：只挡明显来自外部/跨站的请求，正常的同源页面照常可用。
 */

const HEADER = 'x-wsconn'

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

/** 有没有宿主会话 cookie（有任一带会话意味的 cookie 就算，具体名字随版本可能变）。 */
function hasSessionCookie(req) {
  const raw = req.headers?.cookie
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const names = raw.split(';').map((part) => part.split('=')[0].trim().toLowerCase())
  return names.some((name) => /sess|auth|token|dsh/.test(name))
}

/**
 * 返回 undefined 表示放行，否则返回拒绝原因。
 * 传入 deps.checkAccess 可覆盖（测试用）。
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

  if (hasSessionCookie(req)) return undefined

  const marker = req.headers?.[HEADER]
  if (typeof marker !== 'string' || marker === '') {
    return '缺少调用方凭据：面板接口只对已登录的 DSH 页面开放'
  }
  return undefined
}

export const ACCESS_HEADER = HEADER
