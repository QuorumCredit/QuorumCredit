#!/bin/bash

# Shared curl options for the deployment, test and health-check scripts (issue #2312).
#
# Every network call must be bounded: a stuck endpoint must fail the step, not
# block a deploy or a CI job until the runner is killed. Use the array with
# quotes, e.g.:
#   curl "${CURL_OPTS[@]}" -sf "$url/health"
#
# Override per run with CURL_CONNECT_TIMEOUT (seconds) or CURL_MAX_TIME (seconds).

CURL_OPTS=(
  --connect-timeout "${CURL_CONNECT_TIMEOUT:-10}"
  --max-time "${CURL_MAX_TIME:-30}"
)
