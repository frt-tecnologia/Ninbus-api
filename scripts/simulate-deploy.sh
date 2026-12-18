#!/usr/bin/env bash
# Simula o deploy do ci.yml contra o Docker Compose local. Ver docs/ci-branched-deploy.md.
# Uso: bash scripts/simulate-deploy.sh [escopo]   (auto|full|none|api|dashboard|hawkbit|nginx|api,dashboard)
# Pré-requisitos: stack de pé (docker compose up -d) e terminal bash (Git Bash/WSL).
set -euo pipefail
cd "$(dirname "$0")/.."

scope="${1:-auto}"
ids() { docker inspect --format '{{.Id}}' "$@" | cut -c1-12 | paste -sd' ' -; }

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

# Extrai o SCRIPT real do workflow; adapta apenas o que é exclusivo do EC2
# (git fetch/checkout/reset, cd, sudo, classic builder).
sed -n "/<<'SCRIPT'/,/^          SCRIPT$/p" .github/workflows/ci.yml \
  | sed '1d;$d; s/^          //' \
  | sed '/^git fetch origin release/d; /^git checkout release/d; /^git reset --hard origin/d; /^cd ~\/Ninbus-api$/d' \
  | sed 's/sudo DOCKER_BUILDKIT=0 COMPOSE_DOCKER_CLI_BUILD=0 docker-compose/docker compose/; s/sudo docker-compose/docker compose/g; s/sudo docker/docker/g' \
  > "$tmp"

echo "── IDs antes (hawkbit/api/dashboard/nginx): $(ids hawkbit ninbus-api ninbus-dashboard ninbus-nginx)"
SCOPE_OVERRIDE="$scope" bash "$tmp"
echo "── IDs depois (hawkbit/api/dashboard/nginx): $(ids hawkbit ninbus-api ninbus-dashboard ninbus-nginx)"
echo "── .deployed-sha: $(cat .deployed-sha 2>/dev/null || echo —)"
