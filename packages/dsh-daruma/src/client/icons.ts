/**
 * Icon compatibility across primitives generations.
 *
 * The settings-models editor of DSH 0.2+ names icons `IconXxxOutlineRegular`;
 * 0.1.x shipped `IconXxxOutline16` (and `IconChevronDownOutline14`). The
 * plugin builds against the workspace's dev copy but runs on the host's
 * version, so every icon resolves through this table: the new name first,
 * the old spelling as fallback — the same pattern StatusDock uses for
 * StateDot. An icon neither generation carries resolves to undefined and
 * renders a text fallback rather than throwing inside the slot.
 */

import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'

/** One icon's names across generations, newest first. */
const NAMES: Record<string, readonly string[]> = {
  dragDots: ['IconDragDotsFillRegular', 'IconDragDotsFill16'],
  plus: ['IconPlusOutlineRegular', 'IconPlusOutline16'],
  save: ['IconSaveOutlineRegular', 'IconSaveOutline16'],
  trash: ['IconTrashOutlineRegular', 'IconTrashOutline16'],
  check: ['IconCheckOutlineRegular', 'IconCheckOutline16'],
  chevronDown: ['IconChevronDownOutlineRegular', 'IconChevronDownOutline14'],
}

/** Read one export off the primitives module; a strict test mock throws for
 *  names it does not carry, which a real host answers with `undefined`. */
function lookup(name: string): unknown {
  try {
    return (primitives as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}

/** Resolve one icon across generations; undefined when neither carries it. */
function iconOf(key: string): ((props: IconProps) => React.JSX.Element) | undefined {
  for (const name of NAMES[key] ?? []) {
    const candidate = lookup(name) as
      | ((props: IconProps) => React.JSX.Element)
      | undefined
    if (typeof candidate === 'function') return candidate
  }
  return undefined
}

export const IconDragDots = iconOf('dragDots')
export const IconPlus = iconOf('plus')
export const IconSave = iconOf('save')
export const IconTrash = iconOf('trash')
export const IconCheck = iconOf('check')
export const IconChevronDown = iconOf('chevronDown')
