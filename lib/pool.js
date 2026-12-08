/**
 * 连接池解析器：插件 apply 时注入，驱动（如 dsh 节点、kafka 隧道）用它按名字找别的连接。
 * 驱动只拿到自己的 conn 对象，拿不到整个连接池，所以需要这个回调。
 *
 * 单独放在这里是为了避免循环依赖：config.js 会 import 驱动注册表，
 * 驱动再 import config.js 就会成环。
 */

let poolResolver

export function setPoolResolver(resolver) {
  poolResolver = typeof resolver === 'function' ? resolver : undefined
}

export function resolveFromPool(name) {
  if (poolResolver === undefined || typeof name !== 'string' || name.trim() === '') return undefined
  return poolResolver(name.trim())
}
