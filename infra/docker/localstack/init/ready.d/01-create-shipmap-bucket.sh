#!/bin/sh
set -eu

: "${S3_BUCKET:?S3_BUCKET must be set}"

awslocal s3api head-bucket --bucket "$S3_BUCKET" >/dev/null 2>&1 ||
  awslocal s3 mb "s3://$S3_BUCKET"

echo "Shipmap bucket $S3_BUCKET is ready"
