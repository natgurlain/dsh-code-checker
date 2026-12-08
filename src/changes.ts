/** Read what `edit`, `write` and `apply_patch` changed from the values those tools return. */

import type { Change } from './types.ts'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string | null => value === null || typeof value === 'string'

function changeOf(value: unknown): Change | undefined {
  if (!isRecord(value)) return undefined
  const { path, before, after } = value
  return typeof path === 'string' && isText(before) && isText(after) ? { path, before, after } : undefined
}

/**
 * The files one successful call changed, with their text before and after.
 * DSH's own tools return both texts, so nothing is read or kept to learn the
 * state before the edit. Another plugin's tool of the same name with another
 * result gives an empty list.
 */
export function changesOf(tool: string, value: unknown): Change[] {
  if (!isRecord(value)) return []
  let found: (Change | undefined)[] = []
  if (tool === 'edit' || tool === 'write') found = [changeOf(value)]
  else if (tool === 'apply_patch' && Array.isArray(value.operations)) {
    found = value.operations.flatMap((operation: unknown) =>
      isRecord(operation) && Array.isArray(operation.changes) ? operation.changes.map(changeOf) : [])
  }
  return mergeChanges(found.filter(change => change !== undefined))
}

/** One change per file: the text before the first change and after the last. */
export function mergeChanges(changes: readonly Change[]): Change[] {
  const merged = new Map<string, Change>()
  for (const change of changes) {
    merged.set(change.path, { ...change, before: merged.has(change.path) ? merged.get(change.path)!.before : change.before })
  }
  return [...merged.values()].filter(change => change.before !== change.after)
}
