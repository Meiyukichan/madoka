/**
 * 馆长台账 `curator.json`：一条常驻临时会话 + 每个队列的游标。
 *
 * @module dsh-magica-imp/host/curator/schema
 */
export const CURATOR_VERSION = 1 as const

export interface QueueCursor {
  /** 已消费的行数；处理成功才推进。 */
  readonly consumed: number
  /**
   * 当前这批连续失败了几次。记在台账里而不是内存：重启后计数要保留，
   * 否则每重启一次就把「连续失败 3 次停车」的计数清零（与 castboard 肖像会话的 `attempts` 同义）。
   */
  readonly attempts?: number
}

export interface CuratorFile {
  readonly version: number
  /** 空串 = 上一拍丢弃了会话，下一拍新建。 */
  readonly sessionId: string
  readonly queues: Readonly<Record<string, Readonly<Record<string, QueueCursor>>>>
  readonly lastDrainAt?: number
  readonly lastDrainOk?: boolean
  readonly failureCount: number
  readonly lastError?: string
}

export interface CuratorChannel {
  readonly id: string
  /** 写哪些路径（相对助手根）；用于成功判定与越界检测。 */
  readonly writes: readonly string[]
  /** 每轮注入的通道指引。 */
  readonly guidance: string
  /** 只对这些模板 label 生效；缺省对全部。 */
  readonly labels?: readonly string[]
  /** 失败的批次最多重试几次，超过就停车（缺省 3）。 */
  readonly maxAttempts?: number
}

export const DEFAULT_MAX_ATTEMPTS = 3
export const QUEUE_COMPACT_BYTES = 512 * 1024
export const QUEUE_COMPACT_QUIET_MS = 5 * 60_000

/** 三个默认通道的写入范围与指引。 */
export function defaultChannels(): readonly CuratorChannel[] {
  return [
    {
      id: 'persona',
      writes: ['persona'],
      labels: undefined,
      guidance: 'Update persona/ in place. Only durable self-facts: character, discipline (only explicit must/never, tagged [observed YYYY-MM-DD]), goals, places, relationships. Never touch person.md.',
    },
    {
      id: 'skill',
      writes: ['skills.json'],
      guidance: 'Append to skills.json as { name, description }. Only skills, MCP servers and workflows the user actually prefers; update an existing entry instead of adding a duplicate; skip anything you cannot describe how to invoke.',
    },
    {
      id: 'memory',
      writes: ['memory', 'index.md'],
      guidance: 'Write memory/events/<YYYY-MM>/<DD>.md, topics/<slug>.md, projects/<slug>.md, lessons.md, errors.md, then rebuild index.md last. If nothing in this batch is worth keeping, append a single <!-- noop --> line to today\'s event file.',
    },
  ]
}

/** 通道是否适用于这个模板 label。 */
export function channelApplies(channel: CuratorChannel, label: string): boolean {
  return channel.labels === undefined || channel.labels.includes(label)
}
