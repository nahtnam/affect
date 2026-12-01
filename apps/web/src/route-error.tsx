import { useRouter } from '@tanstack/react-router'
import type { ErrorComponentProps } from '@tanstack/react-router'

import { Button } from '#/components/ui/button'

export const RouteError = ({ reset }: ErrorComponentProps) => {
  const router = useRouter()

  return (
    <div
      className="mx-auto flex w-full max-w-5xl flex-1 flex-col items-start gap-4 px-6 py-16"
      role="alert"
    >
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <Button
        onClick={() => {
          void router.invalidate().then(reset)
        }}
        type="button"
      >
        Try again
      </Button>
    </div>
  )
}
