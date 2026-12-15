#!/usr/bin/env bash
# Validates the manifests the SDK generates against the pinned Pipeline CRD (cello.version) with a
# real Kubernetes API server: a kind cluster, `kubectl create --dry-run=server --validate=strict`.
# The cluster is deleted afterwards unless KEEP_CLUSTER=1.
set -euo pipefail

cd "$(dirname "$0")/.."

cluster=cello-sdk-ts-crd
context=kind-$cluster

if kind get clusters 2>/dev/null | grep -qx "$cluster"; then
  echo "crd-test: using the existing kind cluster $cluster"
else
  kind create cluster --name "$cluster" --wait 120s
fi
cleanup() {
  if [ "${KEEP_CLUSTER:-}" != "1" ]; then
    kind delete cluster --name "$cluster"
  fi
}
trap cleanup EXIT

kubectl --context "$context" apply -f test/crd/testdata/cello.dev_pipelines.yaml
kubectl --context "$context" wait --for condition=established crd/pipelines.cello.dev --timeout=60s

CRD_TEST_CONTEXT=$context pnpm exec vitest run --config vitest.crd.config.ts
