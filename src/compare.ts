/** Tell the errors an edit introduced from the ones that were there before. */

import { relative, isAbsolute } from 'node:path'
import type { Problem } from './types.ts'

/** Above this many line pairs, changed regions are not aligned line by line. */
const MAX_ALIGNED = 4_000_000

/** For each line of `before` (from 1), the same line in `after`; a changed line has no entry. */
export function mapLines(before: string, after: string): Map<number, number> {
  const a = before.split('\n')
  const b = after.split('\n')
  const map = new Map<number, number>()
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1
    map.set(start, start)
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    map.set(endA, endB)
    endA -= 1
    endB -= 1
  }
  const rows = endA - start
  const columns = endB - start
  if (rows === 0 || columns === 0 || rows * columns > MAX_ALIGNED) return map
  // Longest common subsequence of the changed region.
  const width = columns + 1
  const lengths = new Uint32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = a[start + i] === b[start + j]
        ? lengths[(i + 1) * width + j + 1]! + 1
        : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!)
    }
  }
  for (let i = 0, j = 0; i < rows && j < columns;) {
    if (a[start + i] === b[start + j]) {
      map.set(start + i + 1, start + j + 1)
      i += 1
      j += 1
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) i += 1
    else j += 1
  }
  return map
}

/**
 * The errors in `after` that `before` did not have. An error is an old one when
 * the same code was reported at the same place on an unchanged line (its wording
 * may name a type that changed), or when the same error moved elsewhere.
 */
export function introduced(before: readonly Problem[], after: readonly Problem[], textBefore: string | null, textAfter: string): Problem[] {
  if (textBefore === null || before.length === 0) return [...after]
  const lines = mapLines(textBefore, textAfter)
  const old = new Set(before)
  const take = (match: (problem: Problem) => boolean): boolean => {
    for (const problem of old) {
      if (match(problem)) return old.delete(problem)
    }
    return false
  }
  return after
    .filter(problem => !take(was => was.code === problem.code && was.column === problem.column && lines.get(was.line) === problem.line))
    .filter(problem => !take(was => was.code === problem.code && was.message === problem.message))
}

export interface Finding extends Problem {
  path: string
  /** The checker that found it, such as `TypeScript 6.0.3`. */
  checker: string
}

const MAX_MESSAGE = 240

/** The text added to the tool result, or undefined when there is nothing to say. */
export function report(findings: readonly Finding[], folder: string, maxErrors: number): string | undefined {
  if (findings.length === 0) return undefined
  const checkers = [...new Set(findings.map(finding => finding.checker))].join(', ')
  const shown = findings.slice(0, maxErrors).map((finding) => {
    const inside = relative(folder, finding.path)
    const path = inside === '' || inside.startsWith('..') || isAbsolute(inside) ? finding.path : inside
    const message = finding.message.replace(/\s+/gu, ' ').trim()
    const short = message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE - 1)}…` : message
    return `${path}:${finding.line}:${finding.column} ${finding.code === '' ? '' : `${finding.code}: `}${short}`
  })
  const rest = findings.length - shown.length
  return [
    `This change introduced ${findings.length === 1 ? '1 error' : `${findings.length} errors`} (${checkers}):`,
    ...shown,
    ...rest > 0 ? [`… and ${rest} more`] : [],
  ].join('\n')
}
