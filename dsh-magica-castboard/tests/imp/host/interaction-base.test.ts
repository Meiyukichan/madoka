/**
 * Default base URL for the interaction API: the path is fixed (castboard mount prefix),
 * and the origin comes from the local web server.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { CASTBOARD_BASE_PATH, defaultInteractionBase } from '../../../src/host/imp/assembly.ts'

describe('defaultInteractionBase', () => {
  it('uses the web server origin and the fixed castboard path', () => {
    const ctx = {
      get: (name: string) => (name === 'webServer' ? { getOrigin: () => 'http://127.0.0.1:3085' } : undefined),
    }
    assert.equal(defaultInteractionBase(ctx), `http://127.0.0.1:3085${CASTBOARD_BASE_PATH}`)
  })

  it('trims a trailing slash on the origin', () => {
    const ctx = { get: () => ({ getOrigin: () => 'http://127.0.0.1:3080/' }) }
    assert.equal(defaultInteractionBase(ctx), 'http://127.0.0.1:3080/api/castboard')
  })

  it('falls back to DSH_WEB_URL when the server has not bound yet', () => {
    const saved = process.env['DSH_WEB_URL']
    process.env['DSH_WEB_URL'] = 'http://127.0.0.1:3999/'
    try {
      const ctx = { get: () => ({ getOrigin: () => { throw new Error('not listening') } }) }
      assert.equal(defaultInteractionBase(ctx), 'http://127.0.0.1:3999/api/castboard')
    } finally {
      if (saved === undefined) delete process.env['DSH_WEB_URL']
      else process.env['DSH_WEB_URL'] = saved
    }
  })

  it('returns undefined when nothing is known', () => {
    const saved = process.env['DSH_WEB_URL']
    delete process.env['DSH_WEB_URL']
    try {
      assert.equal(defaultInteractionBase({ get: () => undefined }), undefined)
    } finally {
      if (saved !== undefined) process.env['DSH_WEB_URL'] = saved
    }
  })
})
