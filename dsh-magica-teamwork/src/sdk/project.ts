/**
 * Read-only project view (B2 / B7): `client.project.list()` / `client.project.members()`.
 *
 * Why it coexists with `teamwork.project`:
 *  - The legacy castboard `project` group is the read-only view on "/api/internal/projects*" (my projects + members);
 *  - Write operations (create / update / delete / add member / transfer) live in `teamwork.project`.
 * The paths differ (`/projects/mine` + `/projects/{id}/members`), so they do not overlap.
 */

import type { CastboardTransport } from './transport.js'
import { castboardOk, type CastboardResult } from './result.js'
import type { CastboardProject, CastboardProjectMember } from './types.js'
import { toProjectId } from './wire.js'
import { mapFailure } from './teamwork/shared.js'

export class CastboardProjectApi {
  constructor(private readonly transport: CastboardTransport) {}

  /** B2 `GET /projects/mine`: projects I participate in (**bare array**, not paginated) */
  async list(query: { includeArchived?: boolean } = {}): Promise<CastboardResult<CastboardProject[]>> {
    const result = await this.transport.call<CastboardProject[] | null>('projectList', {}, {
      query: { includeArchived: query.includeArchived },
    })
    if (!result.ok) return result
    return castboardOk(result.status, Array.isArray(result.data) ? result.data : [])
  }

  /** B7 `GET /projects/{id}/members`: project members (non-members get 404) */
  async members(projectId: number | string): Promise<CastboardResult<CastboardProjectMember[]>> {
    const id = toProjectId(projectId)
    if (!id.ok) return id.fail
    const result = await this.transport.call<CastboardProjectMember[] | null>('projectMembers', { id: id.value })
    if (!result.ok) return mapFailure(result, { 403: 'forbidden', 404: 'project_not_found' })
    return castboardOk(result.status, Array.isArray(result.data) ? result.data : [])
  }
}
