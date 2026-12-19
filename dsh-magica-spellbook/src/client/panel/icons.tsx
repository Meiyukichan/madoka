/**
 * Icon thin layer: icon **values are real components from `@deepseek-ai/dsh-client-ui-primitives`**; this only
 * re-exports them and draws no `<svg>` of its own.
 *
 * 0.2 icon names are `IconXxxOutlineRegular` / `IconXxxOutlineMedium` (`lib/types/icons/index.d.ts`), props are
 * `IconProps { size?: number; className?: string }`, and default sizes come from the glyphs (chevron 14px, others 16px).
 *
 * ⚠️ Why there is one type declaration here (the only one):
 * `0.2.0-rc.2`'s `lib/types/index.d.ts` says `export * from './icons/index.tsx'`, but the published `files` only
 * contain `lib/index.js` / `lib/**\/*.css` / `lib/types/**\/*.d.ts` — the referenced `lib/types/icons/index.tsx`
 * was **never published**, so icons are unreachable on the type surface:
 * - `import { IconCheckOutlineRegular } from '…/dsh-client-ui-primitives'` → TS2305 (no such export);
 * - taking it directly from `…/lib/types/icons/index.d.ts` → blocked by the `exports` map (TS2307).
 *
 * Yet these icons **do exist and work at runtime** in `lib/index.js` (this layer checked each one). Therefore:
 * - Values: still taken from the same bare specifier, always the real component provided by the host module table (external, not bundled);
 * - Types: only add "these exports exist and props are `size`/`className`" (**never rewrite** any dsh semantic shape).
 *
 * Once upstream is fixed (publishes `icons/index.d.ts` or changes to `export * from './icons/index.d.ts'`),
 * delete `RealIcon` and re-export straight from `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * @module dsh-magica-spellbook/client/panel/icons
 */

import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { ComponentType } from 'react'

/** Type surface of icon components (same shape as dsh `IconProps`; only so JSX can see the real components). */
type RealIcon = ComponentType<{ size?: number; className?: string }>

/** See the file header: icons that exist at runtime but are missing from the type surface. */
interface RealIcons {
  IconCheckOutlineRegular: RealIcon
  IconChevronDownOutlineRegular: RealIcon
  IconChevronLeftOutlineRegular: RealIcon
  IconChevronRightOutlineRegular: RealIcon
  IconChevronUpOutlineRegular: RealIcon
  IconCloseOutlineRegular: RealIcon
  IconEditOutlineRegular: RealIcon
  IconFolderCloseRegular: RealIcon
  IconFolderOpenRegular: RealIcon
  IconLoadingOutlineRegular: RealIcon
  IconPlusOutlineRegular: RealIcon
}

const icons = primitives as unknown as RealIcons

export const {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLoadingOutlineRegular,
  IconPlusOutlineRegular,
}: RealIcons = icons

/** Icon props (same as dsh `IconProps`). */
export type IconProps = { size?: number; className?: string }
