import { Array, Schema } from 'effect'
import { mkdirSync, rmdirSync } from 'node:fs'
import path from 'node:path'

export class AlchemyShutdownUnconfirmedError extends Schema.TaggedError<
  AlchemyShutdownUnconfirmedError,
  { readonly brand: unique symbol }
>()('AlchemyShutdownUnconfirmedError', { message: Schema.String }) {}

const isShutdownUnconfirmed = Schema.is(AlchemyShutdownUnconfirmedError)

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
  let release = true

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
  } catch (error) {
    release = !isShutdownUnconfirmed(error)
    throw error
  } finally {
    if (release) {
      for (const lock of Array.reverse(acquired)) {
        rmdirSync(lock)
      }
    }
  }
}
