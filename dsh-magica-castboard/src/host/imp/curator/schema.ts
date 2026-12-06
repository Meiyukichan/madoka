/**
 * 馆长台账 `curator.json`：一条常驻临时会话 + 每个队列的游标。
 *
 * @module dsh-magica-castboard/host/imp/curator/schema
 */
import type { ImpXmlNode } from '../context/xml.ts'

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
  /**
   * 当前会话。空串 = 下一拍新建。
   *
   * 它在会话打开成功的那一刻就写入，而不是等本轮成功：否则一轮失败就记不下 id，
   * 下一拍因「没有可续的会话」再建一条，失败几次就堆出几条馆长会话。
   */
  readonly sessionId: string
  readonly queues: Readonly<Record<string, Readonly<Record<string, QueueCursor>>>>
  readonly lastDrainAt?: number
  readonly lastDrainOk?: boolean
  readonly failureCount: number
  readonly lastError?: string
  /** 上一次失败后的退避截止时间（毫秒时间戳）；早于它不开会话。 */
  readonly retryNotBefore?: number
}

/** 通道扩展节点拿到的助手信息（蒸馏上下文与协议渲染共用）。 */
export interface CuratorChannelInput {
  readonly appId: string
  readonly appName: string
  /** 助手库目录。 */
  readonly cwd: string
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
  /**
   * 每轮蒸馏上下文的扩展节点，插在 `</templates>` 之后。
   *
   * 只有自定义通道会提供；内置三通道没有，所以那段 XML 对它们一字不变。
   */
  readonly renderContext?: (input: CuratorChannelInput) => readonly ImpXmlNode[] | undefined
}

export const DEFAULT_MAX_ATTEMPTS = 3
export const QUEUE_COMPACT_BYTES = 512 * 1024
export const QUEUE_COMPACT_QUIET_MS = 5 * 60_000
/** 一轮失败后等多久再开会话；与 router 的 `OPEN_RETRY_MS` 取同一个值。 */
export const FAILED_OPEN_BACKOFF_MS = 30_000

/** 三个默认通道的写入范围与指引。 */
export function defaultChannels(): readonly CuratorChannel[] {
  return [
    {
      id: 'persona',
      // `person.md` **不在可写范围内**：它是「蒸馏永不碰」的文件，只来自创建参数、之后归人。
      // 用 `writes` 排除比在指引里写一句 "never touch" 更硬——判定「写没写」时它根本不参与，
      // `<writes>` 告诉模型的路径里也没有它。
      writes: [
        'persona/character.md',
        'persona/discipline.md',
        'persona/goals.md',
        'persona/places.md',
        'persona/relationships',
      ],
      labels: undefined,
      guidance: 'Update persona/ in place. Only durable self-facts: character, discipline (only explicit must/never, tagged [observed YYYY-MM-DD]), goals, places, relationships. Never touch person.md.\n'
        // character.md 的模板是空文件（底层设定不含任何注释），写法只能写在这里：
        // 一条一个持久特质的格式、350 字预算、以及「什么才算持久」。
        + 'character.md: one durable trait per line, tagged [observed YYYY-MM-DD] or [inferred]; a trait is durable when it would still be true next month, so moods and task facts do not belong; keep the whole file under 350 characters and merge near-duplicates instead of appending.',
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
