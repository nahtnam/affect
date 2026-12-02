import { String } from 'effect'
import { dual } from 'effect/Function'

type GitHubCommand = (args: string[]) => { status: number | null; stdout: string }

type PreviewTarget = { stage: string; repository: string }

const previewStage = /^pr-(?<pullNumber>[1-9][0-9]{0,8})$/u

const repositorySlug =
  /^[A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?\/(?!\.{1,2}$)[A-Za-z\d._-]{1,100}$/u

const commitSha = /^[a-f0-9]{40}$/u

const matchesGitHubResponse = (gh: GitHubCommand, args: string[], expected: string) => {
  try {
    const { status, stdout } = gh(args)

    return status === 0 && String.replace(/\r?\n$/u, '')(stdout) === expected
  } catch {
    return false
  }
}

const requireSource = (repository: string, revision: string) => {
  if (!repositorySlug.test(repository) || !commitSha.test(revision)) {
    throw new Error('Source verification requires a GitHub repository slug and full commit SHA.')
  }
}

export const verifyPushCheck: {
  (revision: string, gh: GitHubCommand): (repository: string) => void
  (repository: string, revision: string, gh: GitHubCommand): void
} = dual(3, (repository: string, revision: string, gh: GitHubCommand) => {
  requireSource(repository, revision)

  const args = [
    'api',
    '--hostname',
    'github.com',
    `repos/${repository}/actions/workflows/check.yml/runs?head_sha=${revision}&event=push&per_page=1`,
    '--jq',
    '.workflow_runs[0] | [.head_sha, .event, .status, .conclusion] | @tsv',
  ]

  if (!matchesGitHubResponse(gh, args, `${revision}\tpush\tcompleted\tsuccess`)) {
    throw new Error(
      'Deployment requires a successful GitHub Actions check.yml push run for the exact commit.',
    )
  }
})

export const verifyPreviewSource: {
  (revision: string, gh: GitHubCommand): (target: PreviewTarget) => void
  (target: PreviewTarget, revision: string, gh: GitHubCommand): void
} = dual(3, (target: PreviewTarget, revision: string, gh: GitHubCommand) => {
  requireSource(target.repository, revision)

  const pullNumber = previewStage.exec(target.stage)?.groups?.['pullNumber']

  if (pullNumber === undefined) {
    throw new Error('Preview source verification requires a pull request stage.')
  }

  const repository = String.toLowerCase(target.repository)

  const args = [
    'api',
    '--hostname',
    'github.com',
    `repos/${target.repository}/pulls/${pullNumber}`,
    '--jq',
    '[.state, .head.sha, (.head.repo.full_name | ascii_downcase), (.base.repo.full_name | ascii_downcase)] | @tsv',
  ]

  if (!matchesGitHubResponse(gh, args, `open\t${revision}\t${repository}\t${repository}`)) {
    throw new Error(
      'Preview deployment requires the exact head of an open pull request from the same repository.',
    )
  }

  verifyPushCheck(target.repository, revision, gh)
})
