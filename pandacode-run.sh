#!/bin/sh
# pandacode-preview: http://127.0.0.1:3082
# Dev preview only: --dev-no-auth skips the sign-in token, using a throwaway state folder.
set -eu
cd "$(dirname "$0")"
SUPERAGENT_HOME="$PWD/.superagent-dev"
export SUPERAGENT_HOME
exec node bin/superagent.js --no-open --port 3082 --dev-no-auth
