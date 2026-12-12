import { getGlobalBroadcastChannel } from 'better-auth/client'
import { useActionState } from 'react'
import { Predicate, String } from 'effect'

import { authClient } from '#/auth/client'
import { Alert, AlertDescription } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { Field, FieldDescription, FieldLabel } from '#/components/ui/field'
import { Input } from '#/components/ui/input'
import { Spinner } from '#/components/ui/spinner'

type CodeError = {
  code?: string | undefined
  message?: string | undefined
  status?: number | undefined
}

type RequestCode = (email: string) => Promise<{ error: CodeError | null }>

type SignInState = {
  email: string
  error: string | null
  enteringCode: boolean
}

const localDemo = import.meta.env.DEV && import.meta.env.AFFECT_LOCAL

const initialState: SignInState = {
  email: localDemo ? 'demo@example.test' : '',
  error: null,
  enteringCode: localDemo,
}

const formString = (value: FormDataEntryValue | null) => (Predicate.isString(value) ? value : '')

const codeErrorMessage = (error: CodeError, fallback: string) => {
  switch (error.code ?? '') {
    case 'INVALID_EMAIL': {
      return 'Enter a valid email address.'
    }

    case 'OTP_EXPIRED': {
      return 'This code has expired. Request a new one.'
    }

    case 'INVALID_OTP': {
      return 'That code didn’t match. Try again.'
    }

    case 'TOO_MANY_ATTEMPTS': {
      return 'Too many attempts. Request a new code.'
    }

    default: {
      if (error.message === 'Enter a valid email address.') {
        return 'Enter a valid email address.'
      }

      if (error.status === 429 || error.message === 'Too many requests. Please try again later.') {
        return 'Too many requests. Try again later.'
      }

      return fallback
    }
  }
}

const submit = async (
  returnTo: string,
  requestCode: RequestCode,
  state: SignInState,
  form: FormData,
): Promise<SignInState> => {
  const action = localDemo ? 'verify' : form.get('action')

  if (action === 'change') {
    return initialState
  }

  const emailValue = form.get('email')
  const otpValue = form.get('otp')
  const { email: stateEmail, enteringCode } = state
  let email = stateEmail

  if (!enteringCode) {
    email = String.toLowerCase(String.trim(formString(emailValue)))
  }

  const verify = action === 'verify'

  const fallback = verify
    ? 'Couldn’t verify the code. Try again.'
    : 'Couldn’t send a sign-in code. Try again.'

  try {
    const result = verify
      ? await authClient.signIn.emailOtp({
          email,
          // This tab is about to load a new document. Only siblings need the session signal.
          fetchOptions: { disableSignal: true },
          otp: formString(otpValue),
        })
      : await requestCode(email)

    if (result.error !== null) {
      return {
        ...state,
        email,
        error: codeErrorMessage(result.error, fallback),
      }
    }

    if (verify) {
      // The OTP plugin refreshes this tab's session. Notify other open tabs too.
      getGlobalBroadcastChannel().post({
        event: 'session',
        data: { trigger: 'getSession' },
        clientId: performance.timeOrigin.toString(),
      })
      window.location.replace(returnTo)
    }

    return {
      email,
      error: null,
      enteringCode: true,
    }
  } catch {
    return {
      ...state,
      email,
      error: fallback,
    }
  }
}

export const SignInForm = ({
  returnTo,
  requestCode,
}: {
  returnTo: string
  requestCode: RequestCode
}) => {
  const [state, action, pending] = useActionState(
    submit.bind(null, returnTo, requestCode),
    initialState,
  )

  return (
    <section className="flex w-full max-w-sm flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">
          {localDemo ? 'Sign in to the local demo' : 'Sign in to your account'}
        </h1>
        <p className="text-muted-foreground text-sm">
          {localDemo ? (
            <>
              Run <code className="whitespace-nowrap">bun run local:code</code> in another terminal
              at the project root.
            </>
          ) : (
            "Use your email address and we'll send you a one-time code."
          )}
        </p>
      </div>
      {state.error === null ? null : (
        <Alert variant="destructive">
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      )}
      <form action={action} className="flex flex-col gap-4">
        {state.enteringCode ? (
          <Field>
            <FieldLabel htmlFor="otp">Verification code</FieldLabel>
            <Input
              autoComplete="one-time-code"
              autoFocus
              aria-describedby="otp-description"
              disabled={pending}
              id="otp"
              name="otp"
              inputMode="numeric"
              maxLength={6}
              pattern="[0-9]{6}"
              placeholder="000000"
              required
            />
            <FieldDescription id="otp-description">
              Enter the code for <span className="font-medium">{state.email}</span>.
            </FieldDescription>
          </Field>
        ) : (
          <Field>
            <FieldLabel htmlFor="email">Email address</FieldLabel>
            <Input
              autoComplete="email"
              autoFocus
              defaultValue={state.email}
              disabled={pending}
              id="email"
              name="email"
              placeholder="you@example.com"
              required
              type="email"
            />
          </Field>
        )}
        <Button
          disabled={pending}
          name="action"
          type="submit"
          value={state.enteringCode ? 'verify' : 'send'}
        >
          {pending ? <Spinner /> : null}
          {state.enteringCode ? 'Verify code' : 'Send code'}
        </Button>
        {state.enteringCode && !localDemo ? (
          <>
            <Button
              disabled={pending}
              formNoValidate
              name="action"
              type="submit"
              value="resend"
              variant="outline"
            >
              Resend code
            </Button>
            <Button
              disabled={pending}
              formNoValidate
              name="action"
              type="submit"
              value="change"
              variant="ghost"
            >
              Change email
            </Button>
          </>
        ) : null}
      </form>
    </section>
  )
}
