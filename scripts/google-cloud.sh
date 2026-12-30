#!/usr/bin/env bash
# Run in Cloud Shell. A project ID alone always resumes an existing project.
# Only --new with a fresh, explicit ID can create a project.
set -euo pipefail
export CLOUDSDK_CORE_DISABLE_PROMPTS=1
fail() { echo "$*" >&2; exit 1; }

[[ '__RELAY_ORIGIN__' == https://* ]] || fail 'Copy the configured script from your relay dashboard.'
create=false
if [[ ${1:-} == --new ]]; then create=true; shift; fi
[[ $# == 1 && $1 =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] ||
  fail 'Supply the existing Google Cloud project ID to resume.'
project=$1
actor=$(gcloud auth list --filter=status:ACTIVE --format='value(account)')
[[ -n $actor ]] || fail 'Sign in to Google Cloud first.'
if [[ $create == true ]]; then
  [[ $project =~ ^mail-relay-[a-f0-9]{10}$ ]] || fail 'Use a generated ID for a new project.'
  echo "Creating $project as $actor"
  gcloud projects create "$project" --name='Mail Relay'
else
  echo "Resuming $project as $actor"
fi
number=$(gcloud projects describe "$project" --format='value(projectNumber)')
[[ $number =~ ^[0-9]+$ ]] || fail "Cannot verify $project."
echo "Keep project ID $project for setup and any retries."
echo "OAuth setup https://console.cloud.google.com/auth/overview?project=$project"
echo "Web redirect __RELAY_ORIGIN__/oauth/google/callback"

# Only enable missing services. Never attach billing or modify location policy.
enabled=$(gcloud services list --enabled --project="$project" --format='value(config.name)')
for service in gmail.googleapis.com iam.googleapis.com pubsub.googleapis.com; do
  if ! grep -Fxq "$service" <<<"$enabled"; then
    gcloud services enable "$service" --project="$project"
  fi
done

topic=gmail-relay
subscription=gmail-relay-push
endpoint='__RELAY_ORIGIN__/push/gmail'
identity="relay-push@$project.iam.gserviceaccount.com"

# Permission failures must not be mistaken for absent resources.
exists() {
  local result
  if result=$(gcloud "$@" --project="$project" --format='value(name)' 2>&1); then
    return 0
  fi
  case "$result" in
    *NOT_FOUND*|*'Resource not found'*|*'does not exist'*) return 1 ;;
    *) fail "$result" ;;
  esac
}

check_subscription() {
  local actual expected
  actual=$(gcloud pubsub subscriptions describe "$subscription" --project="$project" \
    --format='value(topic,pushConfig.pushEndpoint,pushConfig.oidcToken.serviceAccountEmail,pushConfig.oidcToken.audience)')
  expected=$(printf '%s\t%s\t%s\t%s' "projects/$project/topics/$topic" "$endpoint" "$identity" "$endpoint")
  [[ $actual == "$expected" ]] ||
    fail "Subscription $subscription has different settings. Review it in Pub/Sub before continuing."
}

if ! exists pubsub topics describe "$topic"; then
  # New projects can briefly have no permitted storage locations. Retry only
  # that specific error. A persistent restriction needs an administrator.
  for delay in 0 15 30 45 60 60; do
    if (( delay )); then
      echo "Waiting ${delay}s for the project's resource location policy to initialize…"
      sleep "$delay"
    fi
    if message=$(gcloud pubsub topics create "$topic" --project="$project" 2>&1); then
      echo "$message"
      break
    fi
    case "$message" in
      *ALREADY_EXISTS*|*'already exists'*)
        exists pubsub topics describe "$topic" || fail "$message"
        break ;;
      *'does not allow message storage in any GCP region'*) ;;
      *) fail "$message" ;;
    esac
  done
  if ! exists pubsub topics describe "$topic"; then
    echo "$message" >&2
    echo "Review the effective resource location policy for $project" >&2
    echo "https://console.cloud.google.com/iam-admin/orgpolicies/gcp-resourceLocations?project=$project" >&2
    echo "gcloud org-policies describe gcp.resourceLocations --project=$project --effective" >&2
    fail 'Push setup is incomplete. The relay can still check Gmail every 15 minutes.'
  fi
fi

configured=false
if exists pubsub subscriptions describe "$subscription"; then
  check_subscription
  configured=true
fi
if ! exists iam service-accounts describe "$identity"; then
  gcloud iam service-accounts create relay-push --display-name='Mail Relay push identity' --project="$project"
fi
# Additive IAM bindings can be applied again. Limit each grant to one resource.
gcloud pubsub topics add-iam-policy-binding "$topic" --project="$project" \
  --member='serviceAccount:gmail-api-push@system.gserviceaccount.com' --role=roles/pubsub.publisher
gcloud beta services identity create --service=pubsub.googleapis.com --project="$project"
gcloud iam service-accounts add-iam-policy-binding "$identity" --project="$project" \
  --member="serviceAccount:service-$number@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role=roles/iam.serviceAccountTokenCreator
if [[ $configured == false ]]; then
  gcloud pubsub subscriptions create "$subscription" --topic="$topic" \
    --push-endpoint="$endpoint" --push-auth-service-account="$identity" \
    --push-auth-token-audience="$endpoint" --project="$project" \
    --expiration-period=never --min-retry-delay=30s --max-retry-delay=600s
fi
check_subscription
echo "Push subscription verified for $project."

# The optional value identifies a single dashboard check. It grants no access.
probe='__RELAY_PROBE__'
if [[ $probe =~ ^[a-zA-Z0-9_-]{43}$ ]]; then
  echo "Sending a test event to your relay…"
  gcloud pubsub topics publish "$topic" --project="$project" \
    --message="{\"relaySetup\":\"$probe\"}" >/dev/null
  echo 'Test event sent. Return to Mail Relay to check delivery.'
fi
