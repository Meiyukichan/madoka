import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CommentAnnotations,
  commentAnnotationLines,
} from '../src/host/context/comment-annotation.ts'

test('CommentAnnotations: attach, disposer, clear and validation', () => {
  const registry = new CommentAnnotations()
  const removeFirst = registry.annotate('c1', { tag: 'reminder', text: ' first ' })
  registry.annotate('c1', { tag: 'note', text: 'second' })
  assert.deepEqual(registry.get('c1'), [
    { tag: 'reminder', text: 'first' },
    { tag: 'note', text: 'second' },
  ])
  removeFirst()
  assert.deepEqual(registry.get('c1'), [{ tag: 'note', text: 'second' }])
  registry.clear(['c1'])
  assert.deepEqual(registry.get('c1'), [])

  assert.throws(
    () => registry.annotate('c2', { tag: 'Bad Tag', text: 'x' }),
    /invalid comment annotation tag/,
  )
  registry.annotate('c2', { tag: 'reminder', text: '   ' })
  assert.deepEqual(registry.get('c2'), [])
  assert.deepEqual(commentAnnotationLines([{ tag: 'bad tag', text: 'x' }]), [])
})
