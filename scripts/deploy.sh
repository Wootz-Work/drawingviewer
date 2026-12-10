#!/usr/bin/env bash
# Deploys the whole service: the CloudFormation stack (file bucket, secret, Lambda + Function URL), then the code
# (API + built viewer page) straight into the Lambda. No artifacts bucket, no CDN.
#
#   scripts/deploy.sh
#
# Settings (environment): STACK (wootz-files), REGION (ap-south-1), FRAME_ANCESTORS, EMAIL_DOMAINS, MAX_CONCURRENCY.
set -euo pipefail
export AWS_PAGER=""

STACK="${STACK:-wootz-files}"
REGION="${REGION:-ap-south-1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "== tests"
(cd "$ROOT/service" && npm test --silent)

echo "== stack $STACK"
PARAMS=(ServiceName="$STACK")
[[ -n "${FRAME_ANCESTORS:-}" ]] && PARAMS+=(FrameAncestors="$FRAME_ANCESTORS")
[[ -n "${EMAIL_DOMAINS:-}" ]] && PARAMS+=(AllowedEmailDomains="$EMAIL_DOMAINS")
[[ -n "${MAX_CONCURRENCY:-}" ]] && PARAMS+=(MaxConcurrency="$MAX_CONCURRENCY")
aws cloudformation deploy --region "$REGION" --stack-name "$STACK" --template-file "$ROOT/infra/template.yaml" \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --parameter-overrides "${PARAMS[@]}"

output() { aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
FUNCTION="$(output ApiFunction)"
BASE_URL="$(output PublicBaseUrl)"

echo "== package (API + viewer page)"
(cd "$ROOT/web" && npm ci --silent --no-audit --no-fund && npm run build --silent)
BUILD="$(mktemp -d -t wootz-files-build)"
trap 'rm -rf "$BUILD"' EXIT
mkdir -p "$BUILD/pkg/site"
cp "$ROOT"/service/src/*.mjs "$BUILD/pkg/"
cp -R "$ROOT/web/dist/." "$BUILD/pkg/site/"
# AWS SDK v3 comes with the Lambda runtime, so the package is our own code and the page only.
(cd "$BUILD/pkg" && zip -qr -X "$BUILD/function.zip" .)
ls -lh "$BUILD/function.zip" | awk '{print "   " $5}'

echo "== upload code → $FUNCTION"
aws lambda update-function-code --region "$REGION" --function-name "$FUNCTION" \
  --zip-file "fileb://$BUILD/function.zip" --publish >/dev/null
aws lambda wait function-updated-v2 --region "$REGION" --function-name "$FUNCTION"

echo "== check"
curl -fsS -o /dev/null -w "   view.html %{http_code}\n" "$BASE_URL/view.html"

echo
echo "Done: $BASE_URL"
echo "Add an app (its secret goes into Glide's Call API header): scripts/add-app.sh wootz-browser"
