/**
 * `issues.json`: the issue projection maintained by the host (main issue + child issue status).
 *
 * **Projection only, no routing**: where messages go is decided by `imp-tracks.json`; this file
 * can be deleted and rebuilt. The distillation session's write scope is the whole
 * `partner/<appId>/`, so guidance must say "never modify issues.json".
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
  /** Maximum child issues kept (default 50). */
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

  /** One tick: read all main issue statuses and write each `issues.json`. Returns the number of files written. */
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
