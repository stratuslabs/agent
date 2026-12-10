#!/usr/bin/env bash
# Create the GitHub Release for a v* tag, once the release workflow has
# published that version to npm.
#
# The notes are the version's section of CHANGELOG.md as of the tag: the
# hand-written, user-facing notes the release PR adds. If the tag has no such
# section, the Release falls back to GitHub's generated notes (every pull
# request merged since the previous v* tag this one descends from, with a
# compare link) and the job logs a warning. Without that start tag GitHub
# counts from the latest Release, which can be many tags back.
# A tag that already has a Release, draft or not, is left alone, so a rerun
# of the workflow doesn't fail on it or replace notes someone wrote by hand.
#
# DRY_RUN=1 prints the notes and the command instead of creating anything.
set -euo pipefail

tag="${1:?usage: scripts/github-release.sh <tag>}"
case "$tag" in
  v[0-9]*) ;;
  *)
    echo "refusing $tag: release tags look like v1.2.3" >&2
    exit 1
    ;;
esac

if existing="$(gh release view "$tag" --json isDraft --jq 'if .isDraft then "a draft" else "one" end' 2>/dev/null)"; then
  echo "skip $tag: it already has $existing GitHub Release"
  exit 0
fi

# The lines under "## <version>" up to the next "## " heading, without the
# blank lines around them. "## 0.15.1" doesn't match "## 0.15.10".
changelog_section() {
  awk -v heading="## $1" '
    !found {
      if (index($0, heading) == 1 && (length($0) == length(heading) || substr($0, length(heading) + 1, 1) == " ")) found = 1
      next
    }
    /^## / { exit }
    /^[[:space:]]*$/ { if (started) blanks++; next }
    {
      for (; blanks > 0; blanks--) print ""
      print
      started = 1
    }
  '
}

notes="$(git show "$tag:CHANGELOG.md" 2>/dev/null | changelog_section "${tag#v}" || true)"

# --verify-tag refuses to run if the tag isn't on GitHub, instead of letting
# gh create a tag at the default branch.
args=(release create "$tag" --verify-tag --title "$tag")
previous=""
if [ -n "$notes" ]; then
  notes_file="$(mktemp)"
  trap 'rm -f "$notes_file"' EXIT
  printf '%s\n' "$notes" > "$notes_file"
  args+=(--notes-file "$notes_file")
else
  echo "::warning::CHANGELOG.md at $tag has no section for ${tag#v}, so the Release gets GitHub's generated notes"
  args+=(--generate-notes)
  if previous="$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$tag^" 2>/dev/null)"; then
    args+=(--notes-start-tag "$previous")
  fi
fi
case "$tag" in
  *-*) args+=(--prerelease) ;;
esac

if [ "${DRY_RUN:-}" = "1" ]; then
  if [ -n "$notes" ]; then
    printf '%s\n' "$notes"
  else
    generated=(api 'repos/{owner}/{repo}/releases/generate-notes' -f "tag_name=$tag" --jq .body)
    if [ -n "$previous" ]; then
      generated+=(-f "previous_tag_name=$previous")
    fi
    gh "${generated[@]}"
  fi
  echo
  echo "dry-run: gh ${args[*]}"
  exit 0
fi

gh "${args[@]}"
echo "released $tag"
