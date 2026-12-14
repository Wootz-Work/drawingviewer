#!/usr/bin/env bash
# Adds (or replaces) an app's secret in the service secret and prints it ONCE.
#
#   scripts/add-app.sh wootz-browser
#
# Put the printed secret in the app's Call API header:  Authorization: Bearer <secret>
# Running it again for the same app replaces the secret (the old one stops working within 5 minutes).
set -euo pipefail
export AWS_PAGER=""

APP="${1:?usage: add-app.sh <app-id>   (lowercase letters, digits, dashes)}"
[[ "$APP" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]] || { echo "app id must be lowercase letters, digits and dashes" >&2; exit 1; }
STACK="${STACK:-wootz-files}"
REGION="${REGION:-ap-south-1}"

SECRET_ARN="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='SecretArn'].OutputValue" --output text)"
NEW_SECRET="$(openssl rand -hex 32)"

# The current value never touches the terminal or a file: it is read, changed and written back in one pipe.
aws secretsmanager get-secret-value --region "$REGION" --secret-id "$SECRET_ARN" --query SecretString --output text \
  | APP="$APP" NEW_SECRET="$NEW_SECRET" node -e '
      let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
        const s = JSON.parse(raw); s.apps = s.apps || {}; s.apps[process.env.APP] = process.env.NEW_SECRET;
        process.stdout.write(JSON.stringify(s));
      });' \
  | aws secretsmanager put-secret-value --region "$REGION" --secret-id "$SECRET_ARN" --secret-string file:///dev/stdin >/dev/null

echo "App '$APP' secret (shown once, store it in the app's Call API settings):"
echo "$NEW_SECRET"
