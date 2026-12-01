import { Array } from 'effect'
import { mkdirSync, rmdirSync } from 'node:fs'
import path from 'node:path'

export const withAlchemyLocks = async <A>({
  directory,
  target,
  run,
}: {
  directory: string
  target: { accountId: string; teamId: string }
  run: () => Promise<A> | A
}): Promise<A> => {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const acquired: string[] = []

  try {
    // Fixed order means two callers never need to wait on each other.
    for (const name of [`cloudflare-${target.accountId}`, `convex-${target.teamId}`]) {
      const lock = path.join(directory, name)

      try {
        mkdirSync(lock, { mode: 0o700 })
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
          throw new Error(
            `Another local Alchemy run holds ${lock}. Check that run before retrying.`,
            { cause: error },
          )
        }

        throw error
      }

      acquired.push(lock)
    }

    return await run()
  } finally {
    for (const lock of Array.reverse(acquired)) {
      rmdirSync(lock)
    }
  }
}
