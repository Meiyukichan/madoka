/**
 * `issues.json`：宿主维护的 issue 投影（主 issue + 子 issue 状态）。
 *
 * **只投影、不路由**：消息发到哪由 `imp-tracks.json` 决定；这份文件删了也能重建。
 * 蒸馏会话的写域是整个 `partner/<appId>/`，所以指导里必须写"绝不修改 issues.json"。
 *
 * @module dsh-magica-castboard/host/imp/issues/projection
 */
import { join } from 'node:path'

import type { AppRegistry } from '../apps/registry.ts'
import type { TrackRegistry } from '../tracks/registry.ts'
import { writeJsonAtomic } from '../storage/atomic.ts'
import { appDir } from '../storage/paths.ts'

export interface ProjectionIssue {
  readonly trackId?: string
  readonly issueId: string
  readonly title: string
  readonly status: string
  readonly createdAt?: number
  readonly updatedAt?: number
  readonly cwd?: string
}

export interface ProjectionFile {
  readonly version: number
  readonly updatedAt: number
  readonly main: readonly ProjectionIssue[]
  readonly children: readonly ProjectionIssue[]
}

export interface ProjectionGateway {
  status(issueId: string): Promise<{ status: string } | null>
  children?(issueId: string): Promise<readonly ProjectionIssue[]>
}

export interface IssueProjectionOptions {
  readonly root: string
  readonly apps: Pick<AppRegistry, 'list'>
  readonly tracks: Pick<TrackRegistry, 'tracksOf'>
  readonly gateway: ProjectionGateway
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  /** 子 issue 最多留多少条（缺省 50）。 */
  readonly maxChildren?: number
}

export const PROJECTION_VERSION = 1 as const
export const MAX_CHILDREN = 50

export class IssueProjection {
  private readonly options: IssueProjectionOptions
  private readonly now: () => number

  constructor(options: IssueProjectionOptions) {
    this.options = options
    this.now = options.now ?? (() => Date.now())
  }

  /** 一拍：读全部主 issue 状态，写各自的 `issues.json`。返回写入的文件数。 */
  async tick(): Promise<number> {
    let written = 0
    for (const app of this.options.apps.list()) {
      try {
        const file = await this.project(app.appId)
        if (file === undefined) continue
        writeJsonAtomic(join(appDir(this.options.root, app.appId), 'issues.json'), file)
        written += 1
      } catch (error) {
        this.options.log?.('warn', 'issues-projection-failed', `${app.appId}: ${errorText(error)}`)
      }
    }
    return written
  }

  private async project(appId: string): Promise<ProjectionFile | undefined> {
    const tracks = this.options.tracks.tracksOf(appId)
    if (tracks.length === 0) return undefined

    const main: ProjectionIssue[] = []
    const children: ProjectionIssue[] = []
    for (const track of tracks) {
      if (track.issueId === undefined) continue
      const status = await this.statusOf(track.issueId)
      main.push({
        trackId: track.trackId,
        issueId: track.issueId,
        title: track.label,
        status,
        createdAt: track.createdAt,
        updatedAt: track.updatedAt,
      })
      const childGw = this.options.gateway.children
      if (childGw !== undefined) {
        try {
          children.push(...(await childGw(track.issueId)).slice(0, this.options.maxChildren ?? MAX_CHILDREN))
        } catch (error) {
          this.options.log?.('warn', 'issues-children-failed', `${track.issueId}: ${errorText(error)}`)
        }
      }
    }

    if (main.length === 0) return undefined
    return {
      version: PROJECTION_VERSION,
      updatedAt: this.now(),
      main,
      children: children.slice(0, this.options.maxChildren ?? MAX_CHILDREN),
    }
  }

  private async statusOf(issueId: string): Promise<string> {
    try {
      return (await this.options.gateway.status(issueId))?.status ?? 'missing'
    } catch {
      return 'unknown'
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
