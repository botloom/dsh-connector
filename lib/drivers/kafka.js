/**
 * Kafka 驱动：列 topic、看分区位点、采样消费（不提交位点）、发送消息（默认禁止）。
 *
 * 依赖 kafkajs（npm install kafkajs）。
 * 消费用一个临时 groupId，只读不提交，不影响业务消费组的位点。
 *
 * 很多内网 broker 的 advertised.listeners 是 localhost:9092，外部客户端拿到这个地址
 * 必然连不上；配 tunnelSsh 指一个 SSH 连接，驱动会在本机开一个同名端口做转发。
 */

import net from 'node:net'
import { randomUUID } from 'node:crypto'

import { clampNumber, pickNumber, pickString } from '../driver-kit.js'
import { truncate } from '../format.js'
import { resolveFromPool } from '../pool.js'
import { readSecretValue } from '../secret.js'
import { connectSsh } from '../connectors/ssh.js'

const LABEL = 'Kafka'

function timeoutOf(conn, opts) {
  return clampNumber(conn?.timeoutMs ?? opts?.timeoutMs, 1000, 120000, 15000)
}

async function loadKafka() {
  try {
    const mod = await import('kafkajs')
    const Kafka = mod.Kafka ?? mod.default?.Kafka
    if (typeof Kafka !== 'function') throw new Error('kafkajs 里没有 Kafka 构造器')
    return Kafka
  } catch (error) {
    throw new Error(`Kafka 需要 kafkajs 依赖（在插件目录 npm install kafkajs）：${error?.message ?? error}`)
  }
}

function splitHostPort(text, fallbackPort) {
  const raw = `${text ?? ''}`.trim()
  if (raw === '') return ['', fallbackPort]
  const cut = raw.lastIndexOf(':')
  if (cut < 0) return [raw, fallbackPort]
  const port = Number(raw.slice(cut + 1))
  return [raw.slice(0, cut), Number.isFinite(port) && port > 0 ? port : fallbackPort]
}

function brokersOf(conn) {
  const raw = pickString(conn.brokers)
  if (raw === undefined) throw new Error(`连接 ${conn.name} 缺少 brokers`)
  const list = raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
  if (list.length === 0) throw new Error(`连接 ${conn.name} 的 brokers 为空`)
  return list
}

function saslOf(conn) {
  const mechanism = (pickString(conn.saslMechanism) ?? '').toLowerCase()
  if (mechanism === '' || mechanism === 'none') return undefined
  const username = pickString(conn.saslUser)
  const password = readSecretValue(conn, 'saslPassword')
  if (username === undefined || password === undefined) {
    throw new Error(`连接 ${conn.name} 配了 SASL 但没有 saslUser / saslPassword`)
  }
  const allowed = ['plain', 'scram-sha-256', 'scram-sha-512']
  if (!allowed.includes(mechanism)) {
    throw new Error(`不支持的 SASL 机制：${mechanism}（可用：plain/scram-sha-256/scram-sha-512）`)
  }
  return { mechanism, username, password }
}

/**
 * 通过 SSH 连接在本机开一个端口，把流量转发到 broker。
 * broker 对外通告 localhost:9092 时，只有这种办法能从外部连上。
 */
async function openTunnel(conn, opts) {
  const sshName = pickString(conn.tunnelSsh)
  if (sshName === undefined) return undefined
  const sshConn = resolveFromPool(sshName)
  if (sshConn === undefined) throw new Error(`tunnelSsh 指向的 SSH 连接不存在：${sshName}`)

  const [host, port] = splitHostPort(brokersOf(conn)[0], 9092)
  const localPort = clampNumber(pickNumber(conn.tunnelPort), 1, 65535, port)
  const timeoutMs = timeoutOf(conn, opts)
  let client
  let lastError
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      client = await connectSsh(sshConn, timeoutMs)
      break
    } catch (error) {
      lastError = error
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
  if (client === undefined) throw lastError

  const server = net.createServer((socket) => {
    client.forwardOut('127.0.0.1', localPort, host, port, (error, stream) => {
      if (error) {
        socket.destroy()
        return
      }
      socket.pipe(stream).pipe(socket)
      socket.on('error', () => stream.destroy())
      stream.on('error', () => socket.destroy())
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', (error) =>
      reject(new Error(`本地隧道端口 ${localPort} 打不开：${error?.message ?? error}（换个 tunnelPort）`)),
    )
    server.listen(localPort, '127.0.0.1', () => resolve())
  })

  return {
    localPort,
    close: async () => {
      try {
        client.end()
      } catch {
        /* 忽略 */
      }
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function kafkaOf(Kafka, conn, opts, tunnel) {
  const timeoutMs = timeoutOf(conn, opts)
  return new Kafka({
    clientId: pickString(conn.clientId) ?? 'dsh-connector',
    brokers: tunnel === undefined ? brokersOf(conn) : [`127.0.0.1:${tunnel.localPort}`],
    ssl: conn.ssl === true,
    sasl: saslOf(conn),
    connectionTimeout: timeoutMs,
    requestTimeout: timeoutMs,
    retry: { retries: 1, initialRetryTime: 200 },
  })
}

/** 不同连接可能都要占同一个本地端口（advertised 是 localhost:9092），排队开隧道避免撞车 */
const portQueues = new Map()

function withPortLock(port, task) {
  const previous = portQueues.get(port) ?? Promise.resolve()
  const next = previous.then(task, task)
  portQueues.set(
    port,
    next.catch(() => {}),
  )
  return next
}

async function withClient(conn, opts, fn) {
  const Kafka = await loadKafka()
  const tunnelSsh = pickString(conn.tunnelSsh)
  if (tunnelSsh === undefined) {
    return fn(kafkaOf(Kafka, conn, opts, undefined))
  }
  const [, brokerPort] = splitHostPort(brokersOf(conn)[0], 9092)
  const port = clampNumber(pickNumber(conn.tunnelPort), 1, 65535, brokerPort)
  return withPortLock(port, async () => {
    const tunnel = await openTunnel(conn, opts)
    try {
      return await fn(kafkaOf(Kafka, conn, opts, tunnel))
    } finally {
      await tunnel.close().catch(() => {})
    }
  })
}

function topicOf(conn, args) {
  const topic = pickString(args?.topic) ?? pickString(conn.defaultTopic)
  if (topic === undefined) throw new Error('需要 topic（连接可配 defaultTopic 作默认值）')
  return topic
}

async function topicsAction(conn, args, opts) {
  return withClient(conn, opts, async (kafka) => {
    const admin = kafka.admin()
    await admin.connect()
    try {
      const topics = (await admin.listTopics()).filter((topic) => !topic.startsWith('__')).sort()
      if (topics.length === 0) return { text: '集群里没有业务 topic' }
      return {
        text: `${conn.name} · 共 ${topics.length} 个 topic\n${topics.map((topic) => `· ${topic}`).join('\n')}`,
        meta: { topics },
      }
    } finally {
      await admin.disconnect().catch(() => {})
    }
  })
}

async function describeAction(conn, args, opts) {
  const topic = topicOf(conn, args)
  return withClient(conn, opts, async (kafka) => {
    const admin = kafka.admin()
    await admin.connect()
    try {
      const metadata = await admin.fetchTopicMetadata({ topics: [topic] })
      const entry = metadata.topics?.[0]
      if (entry === undefined) throw new Error(`topic 不存在：${topic}`)
      const offsets = await admin.fetchTopicOffsets(topic).catch(() => [])
      const byPartition = new Map(offsets.map((item) => [item.partition, item]))
      const lines = entry.partitions.map((partition) => {
        const offset = byPartition.get(partition.partitionId)
        const low = offset === undefined ? '—' : offset.low
        const high = offset === undefined ? '—' : offset.high
        const count = offset === undefined ? '—' : Number(offset.high) - Number(offset.low)
        return `p${partition.partitionId}  leader=${partition.leader}  副本=${partition.replicas.length}  offset=${low}→${high}  条数=${count}`
      })
      return {
        text: `topic: ${entry.name}\n分区: ${entry.partitions.length}\n${lines.join('\n')}`,
        meta: { topic: entry.name, partitions: entry.partitions.length },
      }
    } finally {
      await admin.disconnect().catch(() => {})
    }
  })
}

async function peekAction(conn, args, opts) {
  const topic = topicOf(conn, args)
  const limit = clampNumber(pickNumber(args?.limit), 1, 200, 5)
  const fromBeginning = args?.fromBeginning === true
  const budgetMs = clampNumber(pickNumber(args?.timeoutMs), 500, 30000, 4000)

  return withClient(conn, opts, async (kafka) => {
    const consumer = kafka.consumer({ groupId: `dsh-peek-${randomUUID()}`, sessionTimeout: 10000 })
    const messages = []
    await consumer.connect()
    try {
      await consumer.subscribe({ topic, fromBeginning })
      const done = new Promise((resolve) => {
        consumer
          .run({
            eachMessage: async ({ partition, message }) => {
              messages.push({
                partition,
                offset: message.offset,
                key: message.key === null ? '' : message.key.toString(),
                value: message.value === null ? '' : message.value.toString('utf8'),
              })
              if (messages.length >= limit) resolve()
            },
          })
          .catch(() => resolve())
      })
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, budgetMs))])
    } finally {
      await consumer.disconnect().catch(() => {})
    }

    if (messages.length === 0) {
      return { text: `${topic} 在 ${budgetMs}ms 内没有读到新消息（用 fromBeginning 可以从头读）` }
    }
    return {
      text: `${topic} · 读到 ${messages.length} 条（${fromBeginning ? '从头' : '从最新'}）\n${messages
        .map(
          (item) =>
            `p${item.partition}@${item.offset}${item.key === '' ? '' : ` key=${item.key}`}\n  ${truncate(item.value, 600)}`,
        )
        .join('\n')}`,
      meta: { topic, count: messages.length },
    }
  })
}

async function produceAction(conn, args, opts) {
  if (conn.allowWrite !== true) {
    throw new Error(`拒绝发送消息：连接 ${conn.name} 是只读的。确需发送时把连接配置改成 allowWrite: true。`)
  }
  const topic = topicOf(conn, args)
  const value = `${args?.value ?? ''}`
  if (value === '') throw new Error('value 不能为空')
  const key = pickString(args?.key)

  return withClient(conn, opts, async (kafka) => {
    const producer = kafka.producer()
    await producer.connect()
    try {
      const result = await producer.send({
        topic,
        messages: [{ ...(key === undefined ? {} : { key }), value }],
      })
      const first = result?.[0]
      return {
        text: `已发送到 ${topic}${first === undefined ? '' : ` · p${first.partition}@${first.baseOffset}`}`,
        meta: { topic, ...(first === undefined ? {} : { partition: first.partition, offset: first.baseOffset }) },
      }
    } finally {
      await producer.disconnect().catch(() => {})
    }
  })
}

async function groupsAction(conn, args, opts) {
  return withClient(conn, opts, async (kafka) => {
    const admin = kafka.admin()
    await admin.connect()
    try {
      const groups = (await admin.listGroups()).groups ?? []
      if (groups.length === 0) return { text: '没有消费组' }
      const detail = await admin
        .describeGroups(groups.map((group) => group.groupId))
        .catch(() => ({ groups: [] }))
      const stateOf = new Map((detail.groups ?? []).map((group) => [group.groupId, group.state]))
      return {
        text: groups
          .slice(0, 50)
          .map((group) => `${group.groupId}  ${stateOf.get(group.groupId) ?? ''}`.trim())
          .join('\n'),
        meta: { groups: groups.length },
      }
    } finally {
      await admin.disconnect().catch(() => {})
    }
  })
}

export default {
  kind: 'kafka',
  label: LABEL,
  category: 'queue',
  aliases: ['kafka-cluster', 'broker'],
  defaultPort: 9092,
  fields: [
    { name: 'brokers', label: 'Brokers', type: 'text', required: true, placeholder: '172.16.22.140:9092' },
    { name: 'clientId', label: 'Client ID', type: 'text', placeholder: 'dsh-connector' },
    { name: 'defaultTopic', label: '默认 topic', type: 'text' },
    { name: 'ssl', label: 'TLS', type: 'boolean' },
    {
      name: 'tunnelSsh',
      label: 'SSH 隧道连接',
      type: 'text',
      hint: 'broker 对外通告 localhost:9092 时（很常见），填一个 SSH 连接名，本机开同端口转发过去。',
      placeholder: '172.16.22.140',
    },
    { name: 'tunnelPort', label: '隧道本地端口', type: 'number', placeholder: '9092' },
    {
      name: 'saslMechanism',
      label: 'SASL 机制',
      type: 'select',
      options: ['none', 'plain', 'scram-sha-256', 'scram-sha-512'],
    },
    { name: 'saslUser', label: 'SASL 用户名', type: 'text' },
    { name: 'saslPassword', label: 'SASL 密码', type: 'password' },
    { name: 'saslPasswordEnv', label: 'SASL 密码环境变量', type: 'text' },
    { name: 'allowWrite', label: '允许发送消息', type: 'boolean' },
    { name: 'timeoutMs', label: '超时（毫秒）', type: 'number' },
  ],
  secretFields: ['saslPassword'],
  actions: [
    { id: 'topics', label: '列 topic', primary: true, params: [] },
    {
      id: 'describe',
      label: '看分区与位点',
      params: [{ name: 'topic', label: 'Topic', type: 'text', required: true }],
    },
    {
      id: 'peek',
      label: '采样消费',
      params: [
        { name: 'topic', label: 'Topic', type: 'text', required: true },
        { name: 'limit', label: '条数', type: 'number', placeholder: '5' },
        { name: 'fromBeginning', label: '从头读', type: 'boolean' },
      ],
    },
    { id: 'groups', label: '消费组', params: [] },
    {
      id: 'produce',
      label: '发送消息',
      params: [
        { name: 'topic', label: 'Topic', type: 'text', required: true },
        { name: 'key', label: 'Key', type: 'text' },
        { name: 'value', label: '消息内容', type: 'textarea', required: true },
      ],
    },
  ],

  validate(conn) {
    return {
      ...conn,
      brokers: pickString(conn.brokers) ?? '',
      clientId: pickString(conn.clientId) ?? 'dsh-connector',
      saslMechanism: pickString(conn.saslMechanism) ?? 'none',
      ssl: conn.ssl === true,
      allowWrite: conn.allowWrite === true,
    }
  },

  async probe(conn, opts) {
    const startedAt = Date.now()
    return withClient(conn, opts, async (kafka) => {
      const admin = kafka.admin()
      await admin.connect()
      try {
        const cluster = await admin.describeCluster()
        const brokers = (cluster.brokers ?? []).map((broker) => `${broker.host}:${broker.port}`)
        return {
          detail: `${LABEL} ${brokersOf(conn).join(',')} · ${brokers.length} 个 broker${
            brokers.length === 0 ? '' : `（${brokers.slice(0, 3).join('、')}）`
          }`,
          elapsedMs: Date.now() - startedAt,
        }
      } finally {
        await admin.disconnect().catch(() => {})
      }
    })
  },

  async call(conn, action, args, opts) {
    if (action === 'topics') return topicsAction(conn, args, opts)
    if (action === 'describe') return describeAction(conn, args, opts)
    if (action === 'peek') return peekAction(conn, args, opts)
    if (action === 'groups') return groupsAction(conn, args, opts)
    if (action === 'produce') return produceAction(conn, args, opts)
    throw new Error(
      `${LABEL} 连接 ${conn.name} 不支持动作「${action}」，可用：topics / describe / peek / groups / produce`,
    )
  },

  describe(conn) {
    const ssl = conn.ssl === true ? ' TLS' : ''
    const sasl = (pickString(conn.saslMechanism) ?? 'none') !== 'none' ? ` SASL=${conn.saslMechanism}` : ''
    const tunnel = pickString(conn.tunnelSsh) === undefined ? '' : ` 经 SSH ${conn.tunnelSsh}`
    return `${LABEL} ${brokersOf(conn).join(',')}${ssl}${sasl}${tunnel}${conn.allowWrite === true ? ' 可发消息' : ' 只读'}`
  },
}
