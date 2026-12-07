#!/usr/bin/env bash
# Configure GitHub Actions on the existing trusted Affect template repository.
set +x
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage='Usage: bash scripts/configure-deploy.sh [--pin-access] [OWNER/REPO]'
pin_access=false
if [[ "${1:-}" == --pin-access ]]; then
  pin_access=true
  shift
fi
if [[ "${1:-}" == --help ]]; then
  printf '%s\n' "$usage"
  exit 0
fi
[[ "$#" -le 1 ]] || fail "$usage"

anchor=${1:-}
if [[ -z "$anchor" ]]; then
  remote=$(git remote get-url origin 2>/dev/null) ||
    fail 'Pass the trusted Affect repository as OWNER/REPO.'
  case "$remote" in
    https://github.com/*) anchor=${remote#https://github.com/} ;;
    git@github.com:*) anchor=${remote#git@github.com:} ;;
    ssh://git@github.com/*) anchor=${remote#ssh://git@github.com/} ;;
    *) fail 'Pass the trusted Affect repository as OWNER/REPO.' ;;
  esac
  anchor=${anchor%.git}
fi
[[ "$anchor" =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9._-]+$ ]] ||
  fail 'Pass the trusted Affect repository as OWNER/REPO.'

anchor=$(gh api --hostname github.com "repos/$anchor" --jq \
  'select(.permissions.admin and .default_branch == "main" and (.archived | not)) | .full_name') ||
  fail 'Sign in to GitHub CLI as an administrator of the trusted Affect repository.'
[[ -n "$anchor" ]] || fail 'Use a repository you administer with main as its default branch.'

config=$(gh api --hostname github.com "repos/$anchor/contents/app-config.ts?ref=main" \
  -H 'Accept: application/vnd.github.raw+json') ||
  fail 'Push the Affect template to main before configuring deployments.'
domain_export=$(grep -E '^[[:space:]]*export[[:space:]]+const[[:space:]]+appDomain[[:space:]]*=' <<< "$config") ||
  fail 'Use the trusted Affect template repository with appDomain empty.'
[[ "$domain_export" == "export const appDomain = ''" ]] ||
  fail 'Use the trusted Affect template repository with appDomain empty.'

workflow=$(gh api --hostname github.com "repos/$anchor/actions/workflows/org-deploy.yml" --jq .state) ||
  fail 'Push the Deploy apps workflow to main first.'
[[ "$workflow" == active ]] || fail 'Enable the Deploy apps workflow in GitHub Actions first.'

gh_repo() {
  gh "$@" --repo "github.com/$anchor"
}

variables=$(gh_repo variable list --json name,value --jq \
  '.[] | select(.name == "CLOUDFLARE_ACCOUNT_ID" or .name == "AFFECT_DEPLOY_CONTROLLER") | [.name,.value] | @tsv') ||
  fail 'Give your GitHub CLI login access to the repository’s Actions variables.'
secrets=$(gh_repo secret list --app actions --json name --jq '.[].name') ||
  fail 'Give your GitHub CLI login access to the repository’s Actions secrets.'

stored_account=
stored_anchor=
while IFS=$'\t' read -r name value; do
  case "$name" in
    CLOUDFLARE_ACCOUNT_ID) stored_account=$value ;;
    AFFECT_DEPLOY_CONTROLLER) stored_anchor=$value ;;
  esac
done <<< "$variables"
[[ -z "$stored_anchor" || "$stored_anchor" == "$anchor" ]] ||
  fail 'Correct the conflicting AFFECT_DEPLOY_CONTROLLER variable in GitHub first.'

printf 'Only use %s if you trust everyone who can push workflows there.\n' "$anchor"
account=$stored_account
if [[ -z "$account" ]]; then
  IFS= read -r -p 'Cloudflare account ID: ' account || fail 'Enter a Cloudflare account ID.'
fi
[[ "$account" =~ ^[a-f0-9]{32}$ ]] ||
  fail 'Use the 32-character CLOUDFLARE_ACCOUNT_ID from your Cloudflare dashboard.'

required=(DEPLOY_GITHUB_TOKEN CLOUDFLARE_API_TOKEN CONVEX_ACCESS_TOKEN)
if [[ "$pin_access" == true ]]; then
  required+=(AFFECT_ACCESS_EMAILS)
fi
for name in "${required[@]}"; do
  if [[ $'\n'"$secrets"$'\n' == *$'\n'"$name"$'\n'* ]]; then
    continue
  fi
  [[ -t 0 && -t 1 ]] || fail "Run from a terminal to set $name."
  [[ "$(gh config get prompt)" == enabled ]] ||
    fail 'Run gh config set prompt enabled before pasting deployment credentials.'
  printf 'Set %s for %s.\n' "$name" "$anchor"
  env -u GH_PROMPT_DISABLED gh secret set "$name" --app actions --repo "github.com/$anchor" ||
    fail "Check permission to set $name and rerun this command."
done

if [[ -z "$stored_account" ]]; then
  gh_repo variable set CLOUDFLARE_ACCOUNT_ID --body "$account" ||
    fail 'Check permission to set CLOUDFLARE_ACCOUNT_ID and rerun this command.'
fi
if [[ -z "$stored_anchor" ]]; then
  gh_repo variable set AFFECT_DEPLOY_CONTROLLER --body "$anchor" ||
    fail 'Check permission to set AFFECT_DEPLOY_CONTROLLER and rerun this command.'
fi

printf 'GitHub deployment settings are configured on %s. Use Deploy apps to inspect the first run.\n' "$anchor"
