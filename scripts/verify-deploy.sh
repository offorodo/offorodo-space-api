#!/usr/bin/env bash
# Signed-out check: a deployed owner route answers 401; 501 means the Worker is out of date.
base="${1:?usage: scripts/verify-deploy.sh https://your-worker.workers.dev}"
failed=0
for path in overview auth/sessions activity; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "${base%/}/api/v1/$path")
  echo "$code /api/v1/$path"
  [ "$code" = 401 ] || failed=1
done
exit $failed
