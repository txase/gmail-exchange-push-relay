#!/usr/bin/env bash
# Exercise the exact Cloud Shell input, using local stand-ins for gcloud and sleep.
set -euo pipefail
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
export MOCK_DIR="$dir" PATH="$dir:$PATH"
project=mail-relay-1234567890
cat > "$dir/sleep" <<'MOCK'
#!/usr/bin/env bash
echo "sleep $*" >> "$MOCK_DIR/log"
MOCK
cat > "$dir/gcloud" <<'MOCK'
#!/usr/bin/env bash
set -eu
cd "$MOCK_DIR"
echo "$*" >>log
missing() { echo 'NOT_FOUND: Resource not found' >&2; exit 1; }
case "$*" in
  'auth list '*) echo 'operator@example.org' ;;
  'projects describe '*) echo 123456789 ;;
  'projects create '*) touch project ;;
  'services list '*) printf '%s\n' gmail.googleapis.com iam.googleapis.com pubsub.googleapis.com ;;
  'services enable '*) exit 1 ;;
  'pubsub topics publish '*) [[ -f subscription ]] ;;
  'pubsub topics describe '*) [[ -f topic ]] || missing; echo gmail-relay ;;
  'pubsub topics create '*)
    case "$SCENARIO" in
      transient|restricted)
        if [[ $SCENARIO == restricted || ! -f retried ]]; then
          touch retried
          echo 'The organization policy does not allow message storage in any GCP region where Cloud Pub/Sub is present.' >&2
          exit 1
        fi ;;
      denied) echo 'PERMISSION_DENIED' >&2; exit 1 ;;
    esac
    touch topic ;;
  'pubsub subscriptions describe '*)
    [[ -f subscription ]] || missing
    endpoint=https://relay.example.com/push/gmail
    [[ $SCENARIO != mismatch ]] || endpoint=https://other.example.org
    printf 'projects/mail-relay-1234567890/topics/gmail-relay\t%s\trelay-push@mail-relay-1234567890.iam.gserviceaccount.com\t%s\n' "$endpoint" "$endpoint" ;;
  'iam service-accounts describe '*) [[ -f account ]] || missing; echo relay-push ;;
  'iam service-accounts create '*) touch account ;;
  'pubsub topics add-iam-policy-binding '*|'beta services identity create '*|'iam service-accounts add-iam-policy-binding '*) ;;
  'pubsub subscriptions create '*) touch subscription ;;
  *) echo "Unexpected gcloud invocation: $*" >&2; exit 2 ;;
esac
MOCK
chmod +x "$dir/sleep" "$dir/gcloud"
run_setup() {
  export SCENARIO="$1"
  shift
  : > "$dir/log"
  sed "s|__RELAY_PROBE__|${PROBE:-__RELAY_PROBE__}|" scripts/google-cloud.sh |
    sed 's|__RELAY_ORIGIN__|https://relay.example.com|g' |
    bash -s -- "$@" > "$dir/out" 2>&1
}
reject() {
  if run_setup "$@"; then echo "Unexpected success: $*" >&2; exit 1; fi
}
absent() {
  if grep -Eq "$1" "$dir/log"; then cat "$dir/log" >&2; exit 1; fi
}
reject invalid
[[ ! -s $dir/log ]]
reject invalid 'not-a-project;echo hello'
[[ ! -s $dir/log ]]
touch "$dir/account"
reject denied "$project"
grep -q PERMISSION_DENIED "$dir/out"
absent 'sleep|projects create|add-iam|subscriptions create'
reject restricted "$project"
grep -q 'gcloud org-policies describe gcp.resourceLocations' "$dir/out"
[[ $(grep -c '^sleep' "$dir/log") == 5 ]]
absent 'projects create|add-iam|subscriptions create|billing|set-policy'
rm "$dir/retried"
run_setup transient "$project"
grep -q '^sleep 15' "$dir/log"
[[ $(grep -c '^pubsub topics create' "$dir/log") == 2 ]]
grep -q 'Push subscription verified' "$dir/out"
absent 'projects create|service-accounts create|services enable'
run_setup already "$project"
grep -q 'Push subscription verified' "$dir/out"
absent 'projects create|service-accounts create|topics create|subscriptions create'
absent 'topics publish'
probe=$(printf '%043d' 7)
PROBE="$probe" run_setup already "$project"
grep -Fxq "pubsub topics publish gmail-relay --project=$project --message={\"relaySetup\":\"$probe\"}" "$dir/log"
grep -q 'Test event sent' "$dir/out"
PROBE="$probe" reject mismatch "$project"
grep -q 'different settings' "$dir/out"
absent 'add-iam|subscriptions create|topics publish'
rm "$dir/"{account,topic,subscription,retried}
run_setup transient --new "$project"
grep -q "^projects create $project " "$dir/log"
grep -q '^sleep 15' "$dir/log"
grep -q 'Push subscription verified' "$dir/out"
echo 'PASS Cloud Shell setup, resume, transient location delay, effective policy diagnostics, permissions and conflicting subscriptions'
