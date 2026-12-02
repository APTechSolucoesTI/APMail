#!/usr/bin/env bash
# Usage: backup-production.sh COMPOSE_PROJECT ABSOLUTE_BACKUP_DIRECTORY [--prune-only]
set -euo pipefail
umask 077

project=${1:?Informe o nome exato do projeto Compose}
backup_root=${2:?Informe o diretório absoluto de backups}
mode=${3:-}
[[ "$project" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || { echo 'Projeto inválido' >&2; exit 1; }
[[ "$backup_root" == /* && "$backup_root" != / ]] || { echo 'Diretório de backup inválido' >&2; exit 1; }
[[ $# -le 3 && ( -z "$mode" || "$mode" == --prune-only ) ]] || { echo 'Opção inválida' >&2; exit 1; }
mkdir -p "$backup_root"
backup_root=$(realpath -e -- "$backup_root")
[[ "$backup_root" != / ]] || { echo 'Diretório de backup inválido' >&2; exit 1; }
exec 9>"$backup_root/.backup.lock"
flock -n 9 || { echo 'Um backup já está em execução' >&2; exit 1; }

prune_backups() {
  local LC_ALL=C cutoff candidate name removed=0
  cutoff=$(date -u -d '5 days ago' +%Y%m%dT%H%M%SZ)
  for candidate in "$backup_root"/*; do
    [[ -d "$candidate" && ! -L "$candidate" ]] || continue
    name=${candidate##*/}
    [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z$ && "$name" < "$cutoff" ]] || continue
    if [[ -f "$candidate/project.txt" && $(<"$candidate/project.txt") != "$project" ]]; then
      continue
    fi
    rm -rf --one-file-system -- "$candidate"
    ((removed += 1))
  done
  printf 'Retenção de 5 dias: %s diretórios removidos.\n' "$removed"
}

prune_backups
[[ "$mode" != --prune-only ]] || exit 0

container() {
  local ids
  ids=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1")
  [[ -n "$ids" && "$ids" != *$'\n'* ]] || { echo "Serviço $1 ausente ou duplicado" >&2; return 1; }
  printf '%s' "$ids"
}
api=$(container api)
worker=$(container worker)
postgres=$(container postgres)
redis=$(container redis)
api_image=$(docker inspect --format '{{.Image}}' "$api")
stamp=$(date -u +%Y%m%dT%H%M%SZ)
target="$backup_root/$stamp"
mkdir "$target"

# As chaves ficam em arquivo privado, nunca no log. Guarde cópia em cofre externo.
docker exec "$api" node -e 'for (const key of ["SESSION_SECRET", "CREDENTIALS_ENCRYPTION_KEY"]) { if (!process.env[key]) process.exit(1); console.log(key + "=" + process.env[key]); }' > "$target/secrets.env"

resume_service() {
  local service=$1 id=$2 attempt
  for attempt in 1 2 3; do
    if timeout 30s docker start "$id" >/dev/null &&
      [[ $(timeout 10s docker inspect --format '{{.State.Running}}' "$id") == true ]]; then
      return 0
    fi
    printf 'Tentativa %s de retomar %s falhou.\n' "$attempt" "$service" >&2
    if [[ "$attempt" != 3 ]]; then sleep 5; fi
  done
  return 1
}

resume() {
  local failed=0
  resume_service api "$api" || failed=1
  resume_service worker "$worker" || failed=1
  if ((failed)); then return 1; fi
  needs_resume=0
  printf 'API e worker em execução às %s.\n' "$(date -Is)"
}

on_exit() {
  local status=$?
  if ((needs_resume)) && ! resume; then
    echo 'Falha ao retomar API ou worker após o backup.' >&2
    status=1
  fi
  exit "$status"
}

needs_resume=1
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker stop --time 45 "$api" "$worker" >/dev/null
docker exec "$postgres" sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > "$target/apmail.dump"
docker run --rm --network none --volumes-from "$api:ro" --entrypoint tar "$api_image" -C /data/storage -czf - . > "$target/storage.tar.gz"
docker exec "$redis" redis-cli SAVE >/dev/null
docker cp "$redis:/data/dump.rdb" "$target/redis.rdb"
if [[ "${APMAIL_BACKUP_LEAVE_STOPPED:-false}" != true ]]; then resume; fi
chmod 600 "$target"/*
printf '%s\n' "$project" > "$target/project.txt"
(cd "$target" && sha256sum apmail.dump storage.tar.gz redis.rdb secrets.env project.txt > checksums.sha256)
(cd "$target" && sha256sum -c checksums.sha256 >/dev/null)
printf '{"status":"completed","completed_at":"%s","checksum_verified":true,"restored_at":null}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$backup_root/backup-report.json.tmp"
mv "$backup_root/backup-report.json.tmp" "$backup_root/backup-report.json"
trap - EXIT INT TERM
printf 'Backup concluído: %s\n' "$target"
