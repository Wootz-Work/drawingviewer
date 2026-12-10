#!/usr/bin/env bash
# Deploys the whole service: the CloudFormation stack (buckets, API, CloudFront), then the viewer page.
#
#   scripts/deploy.sh                        # first deploy, on the CloudFront address
#   CUSTOM_DOMAIN=files.wootz.work CERT_ARN=arn:aws:acm:us-east-1:... scripts/deploy.sh
#
# Settings (environment): STACK (wootz-files), REGION (ap-south-1), FRAME_ANCESTORS, EMAIL_DOMAINS.
set -euo pipefail
export AWS_PAGER=""

STACK="${STACK:-wootz-files}"
REGION="${REGION:-ap-south-1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
ARTIFACTS="${STACK}-artifacts-${ACCOUNT}"

echo "== tests"
(cd "$ROOT/service" && npm test --silent)

echo "== artifacts bucket $ARTIFACTS"
if ! aws s3api head-bucket --bucket "$ARTIFACTS" 2>/dev/null; then
  aws s3api create-bucket --bucket "$ARTIFACTS" --region "$REGION" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
  aws s3api put-public-access-block --bucket "$ARTIFACTS" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
fi

echo "== package and deploy stack $STACK"
PACKAGED="$(mktemp -t wootz-files-packaged).yaml"
aws cloudformation package --region "$REGION" --template-file "$ROOT/infra/template.yaml" \
  --s3-bucket "$ARTIFACTS" --s3-prefix "$STACK" --output-template-file "$PACKAGED" >/dev/null

PARAMS=(ServiceName="$STACK")
[[ -n "${FRAME_ANCESTORS:-}" ]] && PARAMS+=(FrameAncestors="$FRAME_ANCESTORS")
[[ -n "${EMAIL_DOMAINS:-}" ]] && PARAMS+=(AllowedEmailDomains="$EMAIL_DOMAINS")
[[ -n "${CUSTOM_DOMAIN:-}" ]] && PARAMS+=(CustomDomain="$CUSTOM_DOMAIN")
[[ -n "${CERT_ARN:-}" ]] && PARAMS+=(CertificateArn="$CERT_ARN")

aws cloudformation deploy --region "$REGION" --stack-name "$STACK" --template-file "$PACKAGED" \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --parameter-overrides "${PARAMS[@]}"

output() { aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
SITE_BUCKET="$(output SiteBucket)"
DIST_ID="$(output DistributionId)"
BASE_URL="$(output PublicBaseUrl)"

echo "== viewer page → s3://$SITE_BUCKET"
(cd "$ROOT/web" && npm ci --silent --no-audit --no-fund && npm run build --silent)
# The page and script change with each deploy; pdf.js files are versioned by the package and can be cached long.
aws s3 sync "$ROOT/web/dist/vendor" "s3://$SITE_BUCKET/vendor" --delete --cache-control "public, max-age=604800"
aws s3 sync "$ROOT/web/dist" "s3://$SITE_BUCKET" --delete --exclude "vendor/*" --cache-control "no-cache"
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/view.html" "/viewer.js" "/viewer.css" "/" >/dev/null

echo
echo "Done: $BASE_URL"
echo "Add an app (its secret goes into Glide's Call API header): scripts/add-app.sh wootz-browser"
