# TekuCode shell environment.
#
# Sourced by the terminal at session start. Everything here is a shell
# FUNCTION, not a file, on purpose: since Android 10 an app may not execute a
# file it wrote into its own data directory, so a script with a shebang in ~/bin
# would fail with EACCES. A function is read by the running shell instead, and
# that is allowed.
#
#   wget URL [-O path]      download through the app (the shell has no DNS)
#   curl URL [args]         same
#   install-tool URL [name] save a shell script onto PATH
#   tak                     the raw call, if you need it

TEKU_HOME="${HOME:-/data/data/sh.tekucode.mobile/files}"
TEKU_PORT="${TEKU_PORT:-8787}"
TEKU_WORK="$TEKU_HOME/work"

# One POST to the app's loopback API. The body is three plain lines so a shell
# with no JSON library can build it.
tak() {
  _action="${1:-}"; _url="${2:-}"; _target="${3:-}"
  if [ -z "$_action" ] || [ -z "$_url" ]; then
    echo "usage: tak fetch|install URL [PATH|NAME]" >&2
    return 2
  fi
  _key=$(cat "$TEKU_HOME/.teku-key" 2>/dev/null)
  _body="$_action
$_url
$_target"
  _len=$(printf '%s' "$_body" | wc -c | tr -d ' ')
  printf 'POST /api/tool HTTP/1.1\r\nHost: 127.0.0.1\r\nx-teku-key: %s\r\ncontent-type: text/plain\r\ncontent-length: %s\r\nconnection: close\r\n\r\n%s' \
    "$_key" "$_len" "$_body" \
    | nc -w 300 127.0.0.1 "$TEKU_PORT" \
    | awk 'BEGIN{skip=1} { gsub(/\r$/,"") } skip==1 { if (length($0)==0) skip=0; next } { print }'
}

wget() {
  _url=""; _out=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -O|--output-document) _out="${2:-}"; shift 2 ;;
      -o|--output) shift 2 ;;
      -*) shift ;;
      http://*|https://*) _url="$1"; shift ;;
      *) shift ;;
    esac
  done
  if [ -z "$_url" ]; then echo "usage: wget URL [-O path]" >&2; return 2; fi
  tak fetch "$_url" "$_out"
}

curl() { wget "$@" }

install-tool() {
  if [ $# -lt 1 ]; then echo "usage: install-tool URL [NAME]" >&2; return 2; fi
  tak install "$1" "${2:-}"
}

pkg() { install-tool "$@"; }

# Handy aliases for the workspace.
cd "$TEKU_WORK" 2>/dev/null || cd "$TEKU_HOME"
export PATH="$TEKU_HOME/bin:/system/bin:/system/xbin:/vendor/bin:/product/bin"
export PS1='' PS2=''
