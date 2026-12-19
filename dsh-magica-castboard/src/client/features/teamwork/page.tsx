/**
 * Teamwork page: the four-page container comes from the teamwork component library; castboard only injects the locale.
 *
 * @module dsh-magica-castboard/client/features/teamwork/page
 */
import { TeamworkPanel } from '@meiyukichan/dsh-magica-teamwork/client'
import type { ReactNode } from 'react'

import type { Translate } from '../../labels/index.ts'
import { interactionCommentView } from '../interactions/control-comment-card.tsx'

function currentLang(): 'zh' | 'en' {
  try {
    return document.documentElement.lang.toLowerCase().startsWith('en') ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

export function TeamworkPage(props: { t: Translate }): ReactNode {
  return (
    <TeamworkPanel
      t={props.t}
      lang={currentLang()}
      describeComment={comment => interactionCommentView(comment, props.t)}
    />
  )
}
