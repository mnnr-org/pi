#!/bin/sh
# Spec for .husky/pre-commit restaging.
# The hook must keep option-like staged names as paths, and it must not
# split those names on whitespace, newlines, or pathname expansion.
# A staged name of "*" is also a pathspec glob on the second git add,
# so restage has to treat pathspecs literally. git commit is invoked
# without -a, so anything newly committed was staged by the hook.

set -u

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
HOOK=$ROOT/.husky/pre-commit
LOCKFILE_CHECK=$ROOT/scripts/check-lockfile-commit.mjs
FAILED=0

if [ ! -f "$HOOK" ]; then
	echo "missing hook: $HOOK" >&2
	exit 1
fi

TMP_ROOT=$(mktemp -d)
cleanup() {
	rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

fail() {
	echo "FAIL [$CASE]: $*" >&2
	FAILED=1
}

prepare_repo() {
	WT=$TMP_ROOT/$CASE
	HOOKDIR=$WT.hooks
	rm -rf "$WT" "$HOOKDIR"
	mkdir -p "$WT/scripts" "$HOOKDIR"
	cp "$LOCKFILE_CHECK" "$WT/scripts/check-lockfile-commit.mjs"
	cat > "$WT/package.json" << 'EOF'
{
  "name": "pre-commit-hook-fixture",
  "private": true,
  "scripts": {
    "check": "node --eval \"process.exit(0)\"",
    "check:browser-smoke": "node --eval \"require('fs').appendFileSync(process.env.SMOKE_LOG, 'ran\\n')\""
  }
}
EOF
	cat > "$HOOKDIR/pre-commit" << EOF
#!/bin/sh
export PATH="node_modules/.bin:\$PATH"
exec sh -e "$HOOK"
EOF
	chmod +x "$HOOKDIR/pre-commit"
	SMOKE_LOG=$WT.smoke
	export SMOKE_LOG
	: > "$SMOKE_LOG"
	(
		cd "$WT"
		git init -q
		git config user.email dev@example.com
		git config user.name Dev
		git config commit.gpgsign false
		git config core.hooksPath "$HOOKDIR"
		printf 'base\n' > README
		git add -- README package.json scripts/check-lockfile-commit.mjs
		git commit -q -m baseline
	)
}

stage_path() {
	rel=$1
	file=$WT/$rel
	mkdir -p "$(dirname "$file")"
	printf '%s\n' "$2" > "$file"
	(
		cd "$WT"
		git add -- "$rel"
	)
}

rewrite_path() {
	printf '%s\n' "$2" > "$WT/$1"
}

commit_victim() {
	(
		cd "$WT"
		git commit -q -m victim
	)
}

assert_blob() {
	rel=$1
	expected=$2
	out=$WT.blob
	if ! git -C "$WT" cat-file -p "HEAD:$rel" > "$out" 2>/dev/null; then
		fail "$rel missing from commit"
		git -C "$WT" ls-tree -r --name-only HEAD >&2 || true
		return
	fi
	printf '%s\n' "$expected" > "$WT.expected"
	if ! cmp -s "$WT.expected" "$out"; then
		fail "$rel content mismatch"
		echo "expected:" >&2
		cat "$WT.expected" >&2
		echo "actual:" >&2
		cat "$out" >&2
	fi
}

assert_absent() {
	rel=$1
	if git -C "$WT" cat-file -e "HEAD:$rel" 2>/dev/null; then
		fail "$rel was included in the commit"
		git -C "$WT" ls-tree -r --name-only HEAD >&2 || true
	fi
}

assert_smoke_once() {
	count=$(wc -l < "$SMOKE_LOG" | tr -d ' ')
	if [ "$count" -ne 1 ]; then
		fail "browser smoke ran $count times; staged names were expanded before the case match"
	fi
}

# Staged name is a git-add option. Unstaged tracked and untracked files must stay out.
option_path_does_not_sweep_worktree() {
	CASE=$1
	opt=$2
	prepare_repo
	stage_path tracked-placeholder.txt tracked-v1
	(
		cd "$WT"
		git commit -q -m tracked
	)
	rewrite_path tracked-placeholder.txt tracked-v2-unstaged
	printf '%s\n' untracked-placeholder > "$WT/untracked-placeholder.txt"
	stage_path "$opt" option-v1
	rewrite_path "$opt" option-v2
	if ! commit_victim; then
		fail "git commit failed"
		return
	fi
	assert_blob "$opt" option-v2
	assert_blob tracked-placeholder.txt tracked-v1
	assert_absent untracked-placeholder.txt
	assert_smoke_once
}

spaced_path_is_restaged() {
	CASE=spaced-path
	prepare_repo
	stage_path "my file.txt" spaced-v1
	rewrite_path "my file.txt" spaced-v2
	printf '%s\n' untracked-placeholder > "$WT/untracked-placeholder.txt"
	if ! commit_victim; then
		fail "git commit failed"
		return
	fi
	assert_blob "my file.txt" spaced-v2
	assert_absent untracked-placeholder.txt
	assert_smoke_once
}

newline_path_is_restaged() {
	CASE=newline-path
	prepare_repo
	rel=$(printf 'has\nnewline.txt')
	stage_path "$rel" newline-v1
	rewrite_path "$rel" newline-v2
	printf '%s\n' untracked-placeholder > "$WT/untracked-placeholder.txt"
	if ! commit_victim; then
		fail "git commit failed"
		return
	fi
	assert_blob "$rel" newline-v2
	assert_absent untracked-placeholder.txt
	assert_smoke_once
}

glob_path_does_not_sweep_worktree() {
	CASE=glob-star
	prepare_repo
	stage_path '*' star-v1
	rewrite_path '*' star-v2
	printf '%s\n' untracked-placeholder > "$WT/untracked-placeholder.txt"
	if ! commit_victim; then
		fail "git commit failed"
		return
	fi
	assert_blob '*' star-v2
	assert_absent untracked-placeholder.txt
	assert_smoke_once
}

two_paths_are_restaged() {
	CASE=two-paths
	prepare_repo
	stage_path a.txt a-v1
	stage_path b.txt b-v1
	rewrite_path a.txt a-v2
	rewrite_path b.txt b-v2
	if ! commit_victim; then
		fail "git commit failed"
		return
	fi
	assert_blob a.txt a-v2
	assert_blob b.txt b-v2
	assert_smoke_once
}

nested_dash_path_is_restaged() {
	CASE=nested-dash
	prepare_repo
	stage_path dir/-A nested-v1
	rewrite_path dir/-A nested-v2
	printf '%s\n' untracked-placeholder > "$WT/untracked-placeholder.txt"
	if ! commit_victim; then
		fail "git commit failed"
		return
	fi
	assert_blob dir/-A nested-v2
	assert_absent untracked-placeholder.txt
	assert_smoke_once
}

echo "case: dash-A"
option_path_does_not_sweep_worktree dash-A -A
echo "case: dash-dash-all"
option_path_does_not_sweep_worktree dash-dash-all --all
echo "case: spaced-path"
spaced_path_is_restaged
echo "case: newline-path"
newline_path_is_restaged
echo "case: glob-star"
glob_path_does_not_sweep_worktree
echo "case: two-paths"
two_paths_are_restaged
echo "case: nested-dash"
nested_dash_path_is_restaged

if [ "$FAILED" -ne 0 ]; then
	echo "pre-commit staged path tests failed" >&2
	exit 1
fi

echo "pre-commit staged path tests passed"
