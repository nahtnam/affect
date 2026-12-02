import { Schema } from 'effect'

// Match the address syntax accepted by the pinned Better Auth OTP endpoint,
// with the additional length and domain-label limits used for preview mail.
export const isPreviewEmailAddress = Schema.is(
  Schema.String.check(
    Schema.isTrimmed(),
    Schema.isMaxLength(254),
    Schema.isPattern(
      /^(?:[A-Za-z0-9_+'-]+\.)*[A-Za-z0-9_+'-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/u,
    ),
  ),
)
