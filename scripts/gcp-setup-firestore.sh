#!/usr/bin/env bash
# Cloud Run Button precreate hook:
# 1) 启用 Firestore API
# 2) 若尚未创建 (default) Firestore 数据库，则自动创建 Native 模式数据库
# 3) 为 Cloud Run 默认运行服务账号授予 roles/datastore.user 权限
set -euo pipefail

PROJECT_ID="${GOOGLE_CLOUD_PROJECT:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${GOOGLE_CLOUD_REGION:-asia-east1}"

if [[ -z "$PROJECT_ID" ]]; then
  echo "[gcp-setup-firestore] 未检测到 GOOGLE_CLOUD_PROJECT，跳过自动初始化。"
  exit 0
fi

echo "[gcp-setup-firestore] 项目: ${PROJECT_ID} | 地区: ${REGION}"
gcloud services enable firestore.googleapis.com --project="$PROJECT_ID" --quiet

if gcloud firestore databases describe --database="(default)" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "[gcp-setup-firestore] Firestore (default) 数据库已存在，跳过创建。"
else
  echo "[gcp-setup-firestore] 正在创建 Firestore Native 数据库 (location=${REGION})..."
  if ! gcloud firestore databases create \
    --database="(default)" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --type=firestore-native \
    --quiet; then
    echo "[gcp-setup-firestore] 地区 ${REGION} 建库失败，回退使用 asia-east1..."
    gcloud firestore databases create \
      --database="(default)" \
      --project="$PROJECT_ID" \
      --location="asia-east1" \
      --type=firestore-native \
      --quiet || true
  fi
fi

# Firestore TTL needs a timestamp field. The application also checks expiry on every read.
KV_PREFIX="$(printf '%s' "${FIRESTORE_COLLECTION_PREFIX:-bili_mcp}" | LC_ALL=C tr -cd 'a-zA-Z0-9_-')"
gcloud firestore fields ttls update imageExpiresAt \
  --collection-group="${KV_PREFIX:-bili_mcp}_kv" \
  --database="${FIRESTORE_DATABASE_ID:-(default)}" \
  --project="$PROJECT_ID" --enable-ttl --async --quiet

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)' 2>/dev/null || true)"
if [[ -n "$PROJECT_NUMBER" ]]; then
  SA="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
  echo "[gcp-setup-firestore] 为默认运行时账号授予 roles/datastore.user (${SA})..."
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="$SA" \
    --role="roles/datastore.user" \
    --quiet >/dev/null 2>&1 || true
fi

echo "[gcp-setup-firestore] 初始化完成。"
