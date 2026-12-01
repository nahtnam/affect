import { describe, expect, it, vi } from 'vitest'
import { verifyPreviewSource, verifyPushCheck } from '../scripts/alchemy-source'

type GitHubCommand = Parameters<typeof verifyPushCheck>[2]

const target = { stage: 'pr-123', repository: 'Example-Org/My.App' }
const revision = '0123456789abcdef0123456789abcdef01234567'
const otherRevision = '1123456789abcdef0123456789abcdef01234567'
const repository = 'example-org/my.app'
const responseMarker = 'private provider response'

const pullRequestArgs = [
  'api',
  '--hostname',
  'github.com',
  'repos/Example-Org/My.App/pulls/123',
  '--jq',
  '[.state, .head.sha, (.head.repo.full_name | ascii_downcase), (.base.repo.full_name | ascii_downcase)] | @tsv',
]

const pushCheckArgs = [
  'api',
  '--hostname',
  'github.com',
  `repos/Example-Org/My.App/actions/workflows/check.yml/runs?head_sha=${revision}&event=push&per_page=1`,
  '--jq',
  '.workflow_runs[0] | [.head_sha, .event, .status, .conclusion] | @tsv',
]

const pullRequest = `open\t${revision}\t${repository}\t${repository}`
const pushCheck = `${revision}\tpush\tcompleted\tsuccess`

const previewError = new Error(
  'Preview deployment requires the exact head of an open pull request from the same repository.',
)

const checkError = new Error(
  'Deployment requires a successful GitHub Actions check.yml push run for the exact commit.',
)

const invalidSource = new Error(
  'Source verification requires a GitHub repository slug and full commit SHA.',
)

describe(verifyPreviewSource, () => {
  it('checks the open same-repository pull request before checking its push run', () => {
    const gh = vi
      .fn<GitHubCommand>()
      .mockReturnValueOnce({ status: 0, stdout: `${pullRequest}\n` })
      .mockReturnValueOnce({ status: 0, stdout: `${pushCheck}\r\n` })

    verifyPreviewSource(target, revision, gh)

    expect(gh.mock.calls).toStrictEqual([[pullRequestArgs], [pushCheckArgs]])
  })

  it.each([
    ['a closed request', 0, `closed\t${revision}\t${repository}\t${repository}`],
    ['a different head', 0, `open\t${otherRevision}\t${repository}\t${repository}`],
    ['a fork head', 0, `open\t${revision}\tother-org/my.app\t${repository}`],
    ['a different base', 0, `open\t${revision}\t${repository}\tother-org/my.app`],
    ['a missing repository', 0, `open\t${revision}\t\t${repository}`],
    ['unexpected padding', 0, `${pullRequest}\t`],
    ['an extra line', 0, `${pullRequest}\n${responseMarker}`],
    ['a failed command', 1, pullRequest],
    ['a terminated command', null, responseMarker],
  ])('rejects %s before looking up workflow runs', (_label, status, stdout) => {
    const gh = vi.fn<GitHubCommand>().mockReturnValue({ status, stdout })

    expect(() => {
      verifyPreviewSource(target, revision, gh)
    }).toThrow(previewError)
    expect(gh.mock.calls).toStrictEqual([[pullRequestArgs]])
  })

  it('rejects a passing pull request when its exact push run cannot be verified', () => {
    const gh = vi
      .fn<GitHubCommand>()
      .mockReturnValueOnce({ status: 0, stdout: pullRequest })
      .mockReturnValueOnce({ status: 0, stdout: responseMarker })

    expect(() => {
      verifyPreviewSource(target, revision, gh)
    }).toThrow(checkError)
    expect(gh.mock.calls).toStrictEqual([[pullRequestArgs], [pushCheckArgs]])
  })

  it.each(['prod', 'pr-0', 'pr-0123', 'pr-123/other'])('rejects stage %s locally', (stage) => {
    const gh = vi.fn<GitHubCommand>()

    expect(() => {
      verifyPreviewSource({ ...target, stage }, revision, gh)
    }).toThrow(new Error('Preview source verification requires a pull request stage.'))
    expect(gh).not.toHaveBeenCalled()
  })
})

describe(verifyPushCheck, () => {
  it('allows an exact successful push run without looking up a pull request', () => {
    const gh = vi.fn<GitHubCommand>().mockReturnValue({ status: 0, stdout: pushCheck })

    verifyPushCheck(target.repository, revision, gh)

    expect(gh.mock.calls).toStrictEqual([[pushCheckArgs]])
  })

  it.each([
    ['a different revision', 0, `${otherRevision}\tpush\tcompleted\tsuccess`],
    ['a pull_request event', 0, `${revision}\tpull_request\tcompleted\tsuccess`],
    ['a pending run', 0, `${revision}\tpush\tin_progress\t`],
    ['a failed run', 0, `${revision}\tpush\tcompleted\tfailure`],
    ['an empty response', 0, ''],
    ['unexpected padding', 0, ` ${pushCheck}`],
    ['an extra row', 0, `${pushCheck}\n${pushCheck}\n`],
    ['a malformed response', 0, responseMarker],
    ['a failed command', 1, pushCheck],
    ['a terminated command', null, responseMarker],
  ])('rejects %s with a fixed error', (_label, status, stdout) => {
    const gh = vi.fn<GitHubCommand>().mockReturnValue({ status, stdout })

    expect(() => {
      verifyPushCheck(target.repository, revision, gh)
    }).toThrow(checkError)
    expect(gh.mock.calls).toStrictEqual([[pushCheckArgs]])
  })

  it('sanitizes errors thrown by the command callback', () => {
    const gh = vi.fn<GitHubCommand>(() => {
      throw new Error(responseMarker)
    })

    expect(() => {
      verifyPushCheck(target.repository, revision, gh)
    }).toThrow(checkError)
    expect(gh.mock.calls).toStrictEqual([[pushCheckArgs]])
  })

  it.each([
    ['a repository URL', 'https://github.com/Example-Org/My.App', revision],
    ['a relative path', 'Example-Org/..', revision],
    ['an abbreviated SHA', target.repository, '0123456'],
    ['a malformed SHA', target.repository, `${revision}&event=pull_request`],
  ])('rejects %s before invoking the command', (_label, slug, sha) => {
    const gh = vi.fn<GitHubCommand>()

    expect(() => {
      verifyPushCheck(slug, sha, gh)
    }).toThrow(invalidSource)
    expect(gh).not.toHaveBeenCalled()
  })
})
