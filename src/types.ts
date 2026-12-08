/** What one edit did to one file. `null` is a file that did not exist (before) or no longer does (after). */
export interface Change {
  /** Canonical absolute path. */
  path: string
  before: string | null
  after: string | null
}

/** One error, as a checker reported it. Lines and columns start at 1. */
export interface Problem {
  line: number
  column: number
  code: string
  message: string
}

/** The errors of one changed file in the two states. */
export interface FileProblems {
  path: string
  before: Problem[]
  after: Problem[]
}

/** A running (or one-shot) checker for one project. */
export interface Checker {
  /** Load what a check of this file needs, so the first check is quick. */
  warm(path: string): Promise<void>
  /** The errors of the changed files before and after the edit; files outside the project are left out. */
  check(changes: readonly Change[]): Promise<FileProblems[]>
  /** Stop its process and wait until it is gone. */
  stop(): Promise<void>
}
