/**
 * The programs a machine runs. They need a POSIX `sh`, `tar`, `gzip` and a SHA-256 tool, which
 * a plain Linux, macOS or Alpine machine has: nothing is installed there.
 *
 * They travel inside single quotes through whatever login shell the machine has, so they hold
 * no single quote and no backslash before a quote or a backslash.
 */

const FROM_HOME = String.raw`case $work in "~") work=$HOME ;; "~/"*) work=$HOME/${'$'}{work#??} ;; esac`

/**
 * People set up their tools in what a login shell reads, so commands run in one. That can also
 * drop what the machine itself put in the path, so `$path` adds it again at the end.
 */
const LOGIN = String.raw`case ${'$'}{SHELL-} in */bash|*/zsh) shell=$SHELL ;; *) shell=$(command -v bash || echo sh) ;; esac
export OCBOX_PATH="$PATH"
path="PATH=\$PATH:\$OCBOX_PATH; unset OCBOX_PATH"`

const PRELUDE = String.raw`
set -u
say() { echo "$mark $1"; }
fail() { say failed; exit 1; }
${FROM_HOME}
if command -v sha256sum >/dev/null 2>&1; then sum=sha256sum; else sum="shasum -a 256"; fi
hashes() { tr "\n" "\0" | xargs -0 $sum; }
`

/**
 * Arguments: marker, folder, payload bytes, bytes of its first part, 1 when the project should
 * already be there. The payload is two archives: what to do, then the files.
 *
 * Every file is checked before any is written. When the client goes away the payload pipe
 * closes, and that stops the command.
 */
export const RUN_SCRIPT = String.raw`
mark=$1 work=$2 total=$3 first=$4 known=$5
${PRELUDE}
if [ "$known" = 1 ] && [ ! -d "$work" ]; then say gone; exit 0; fi
temp=$(mktemp -d) || fail
trap "rm -rf \"$temp\"" EXIT
trap "exit 143" HUP INT TERM
head -c "$total" >"$temp/in"
[ "$(($(wc -c <"$temp/in")))" = "$total" ] || fail
head -c "$first" "$temp/in" | tar -xzf - -C "$temp" || fail
mkdir -p "$work" && cd "$work" || fail
if [ -s "$temp/files" ]; then
  while read -r p; do
    if [ -L "$p" ]; then echo "$p"; elif [ -e "$p" ] && [ ! -d "$p" ]; then echo "$p"; fi
  done <"$temp/folders" >"$temp/bad"
  while read -r base new p; do
    if [ -L "$p" ] || [ -d "$p" ]; then echo "$p" >&4
    elif [ -e "$p" ]; then echo "$p" >&3
    elif [ "$new" != - ] && [ "$base" != - ] && [ "$base" != any ]; then echo "$p" >&4
    fi
  done <"$temp/files" 3>"$temp/there" 4>>"$temp/bad"
  if [ -s "$temp/there" ]; then
    hashes <"$temp/there" >"$temp/now" || fail
    awk "NR == FNR { p = substr(\$0, length(\$1) + length(\$2) + 3); base[p] = \$1; new[p] = \$2; next }
      { p = substr(\$0, 67); if (base[p] != \"any\" && base[p] != \$1 && new[p] != \$1) print p }" "$temp/files" "$temp/now" >>"$temp/bad"
  fi
  if [ -s "$temp/bad" ]; then say refused; sort -u "$temp/bad"; say end; exit 0; fi
  if [ "$total" -gt "$first" ]; then
    tail -c "+$((first + 1))" "$temp/in" | tar -xzmf - || fail
  fi
  if [ -s "$temp/remove" ]; then tr "\n" "\0" <"$temp/remove" | xargs -0 rm -f -- || fail; fi
fi
command=$(cat "$temp/command")
folder=$(cat "$temp/folder")
if [ -n "$folder" ]; then mkdir -p "$folder" && cd "$folder" || fail; fi
rm -rf "$temp"
trap - EXIT HUP INT TERM
${LOGIN}
say ready
exec 5<&0
(cat <&5 >/dev/null; trap "" TERM; kill -TERM 0; sleep 5; kill -KILL 0) >/dev/null 2>&1 &
watch=$!
"$shell" -lc "$path
$command" </dev/null 5<&-
code=$?
# Some shells say that a job was stopped; that is not for the person who ran the command.
exec 2>/dev/null
kill "$watch"
exit "$code"
`

/**
 * Arguments: marker, folder, then the names never to look into. Prints every file with its hash,
 * reads the wanted paths up to a line with a dot, and answers with an archive of them.
 */
export const READ_SCRIPT = String.raw`
mark=$1 work=$2; shift 2
${PRELUDE}
if ! cd "$work" 2>/dev/null; then say files; say end; exit 0; fi
temp=$(mktemp -d) || fail
trap "rm -rf \"$temp\"" EXIT
names() {
  find . \( -name .git "$@" \) -prune -o -type f -print
}
list() {
  for name do shift; set -- "$@" -o -name "$name"; done
  names "$@"
}
list "$@" >"$temp/all" || fail
find . -type f -perm -100 -print >"$temp/run" 2>/dev/null
say files
if [ -s "$temp/all" ]; then hashes <"$temp/all" || fail; fi
say executable
cat "$temp/run"
say end
while read -r p && [ "$p" != . ]; do echo "$p"; done >"$temp/wanted"
say archive
if [ -s "$temp/wanted" ]; then
  tr "\n" "\0" <"$temp/wanted" | COPYFILE_DISABLE=1 xargs -0 tar -cf - | gzip
fi
`

/** Arguments: folder, and the line to run there; empty for a login shell. */
export const CONNECT_SCRIPT = String.raw`
work=$1
${FROM_HOME}
mkdir -p "$work" && cd "$work" || exit 125
${LOGIN}
exec "$shell" -lc "$path
${'$'}{2:-exec ${'$'}{SHELL:-sh}}"
`
