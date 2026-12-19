/**
 * Icons used by `DirectoryBrowser` (**values come from real components in `@deepseek-ai/dsh-client-ui-primitives`**).
 *
 * Why this file lives in `directory-browser/` instead of reusing `../panel/icons.tsx`:
 * the package's `files` publishes only `lib` + `src/client/directory-browser` (not all of `src`),
 * and `exports["./directory-browser"]` points straight at the `.tsx` here. So **this directory must be
 * self-contained** — a cross-directory relative import breaks when the consumer compiles. `panel/icons.tsx` is
 * bundled into `lib/client.js` and need not appear in published source.
 *
 * ⚠️ Upstream defect (primitives@0.2.0-rc.2): `lib/types/index.d.ts` says `export * from './icons/index.tsx'`,
 * but the published package has no `lib/types/icons/index.tsx`, so `Icon*` is unreachable on the **type surface**
 * (TS2305; going through `lib/types/icons/index.d.ts` is blocked by `exports` as TS2307). These icons
 * **do exist at runtime** in `lib/index.js`. Therefore: values are still taken from the real package (external,
 * not bundled), and types only add "these exports exist and props are size/className" (same shape as the real
 * `IconProps`, without rewriting dsh semantics). Once upstream publishes the missing file, this can degrade to
 * `export * from '@deepseek-ai/dsh-client-ui-primitives'`.
 *
 * @module dsh-magica-spellbook/client/directory-browser/icons
 */

import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { ComponentType } from 'react'

/** Icon component type surface (same as dsh `IconProps`). */
export type IconProps = { size?: number; className?: string }

type RealIcon = ComponentType<IconProps>

interface RealIcons {
  IconCheckOutlineRegular: RealIcon
  IconChevronRightOutlineRegular: RealIcon
  IconEditOutlineRegular: RealIcon
  IconFolderCloseRegular: RealIcon
  IconFolderOpenRegular: RealIcon
  IconPlusOutlineRegular: RealIcon
}

const icons = primitives as unknown as RealIcons

export const {
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconPlusOutlineRegular,
}: RealIcons = icons
