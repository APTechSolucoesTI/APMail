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
  local ids scope=${2:--q}
  ids=$(docker ps "$scope" --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1")
  [[ -n "$ids" && "$ids" != *$'\n'* ]] || { echo "Serviço $1 ausente ou duplicado" >&2; return 1; }
  printf '%s' "$ids"
}
api=$(container api)
worker=$(container worker)
postgres=$(container postgres)
redis=$(container redis)
api_image=$(docker inspect --format '{{.Image}}' "$api")
stage_image=${APMAIL_BACKUP_STAGE_IMAGE:-}
max_pause=${APMAIL_BACKUP_MAX_PAUSE_SECONDS:-600}
[[ "$max_pause" =~ ^[1-9][0-9]{0,4}$ ]] || { echo 'Prazo de pausa inválido' >&2; exit 1; }
if [[ -n "$stage_image" ]]; then
  source_volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/data/storage")}}{{.Name}}{{end}}{{end}}' "$api")
  [[ "$source_volume" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo 'Volume do APMail inválido' >&2; exit 1; }
  stage_volume="${project}_backup_stage"
  [[ "$stage_volume" != "$source_volume" ]]
  docker image inspect "$stage_image" >/dev/null
  docker volume create --label "apmail.backup.project=$project" "$stage_volume" >/dev/null
  [[ $(docker volume inspect -f '{{index .Labels "apmail.backup.project"}}' "$stage_volume") == "$project" ]]
fi

copy_storage() {
  "$@" docker run --rm --network none --user 0 --entrypoint rsync \
    --mount "type=volume,src=$source_volume,dst=/source,readonly" \
    --mount "type=volume,src=$stage_volume,dst=/snapshot" \
    "$stage_image" -a --numeric-ids --delete /source/ /snapshot/
}

if [[ -n "$stage_image" ]]; then
  # Most data is copied while the application continues to serve requests.
  copy_status=0
  copy_storage || copy_status=$?
  if ((copy_status != 0 && copy_status != 24)); then exit "$copy_status"; fi
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
target="$backup_root/$stamp"
mkdir "$target"

# As chaves ficam em arquivo privado, nunca no log. Guarde cópia em cofre externo.
docker exec "$api" node -e 'for (const key of ["SESSION_SECRET", "CREDENTIALS_ENCRYPTION_KEY"]) { if (!process.env[key]) process.exit(1); console.log(key + "=" + process.env[key]); }' > "$target/secrets.env"

resume_service() {
  local service=$1 id attempt
  for attempt in 1 2 3; do
    # Compose may have replaced the containers during the backup.
    if id=$(container "$service" -aq) && timeout 30s docker start "$id" >/dev/null &&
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
  resume_service api || failed=1
  resume_service worker || failed=1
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
deadline=$((SECONDS + max_pause))
within_pause() {
  local remaining=$((deadline - SECONDS))
  if ((remaining <= 0)); then echo 'Prazo de pausa do backup esgotado.' >&2; return 124; fi
  timeout --kill-after=5s "${remaining}s" "$@"
}
within_pause docker stop --time 45 "$api" "$worker" >/dev/null
within_pause docker exec "$postgres" sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > "$target/apmail.dump"
if [[ -n "$stage_image" ]]; then
  # A second pass freezes the copy while the writers are paused.
  copy_storage within_pause
else
  within_pause docker run --rm --network none --volumes-from "$api:ro" --entrypoint tar "$api_image" -C /data/storage -czf - . > "$target/storage.tar.gz"
fi
within_pause docker exec "$redis" redis-cli SAVE >/dev/null
within_pause docker cp "$redis:/data/dump.rdb" "$target/redis.rdb"
if [[ "${APMAIL_BACKUP_LEAVE_STOPPED:-false}" != true ]]; then resume; fi
if [[ -n "$stage_image" ]]; then
  docker run --rm --network none --user 0 \
    --mount "type=volume,src=$stage_volume,dst=/snapshot,readonly" \
    --entrypoint tar "$stage_image" -C /snapshot -czf - . > "$target/storage.tar.gz"
fi
chmod 600 "$target"/*
printf '%s\n' "$project" > "$target/project.txt"
(cd "$target" && sha256sum apmail.dump storage.tar.gz redis.rdb secrets.env project.txt > checksums.sha256)
(cd "$target" && sha256sum -c checksums.sha256 >/dev/null)
printf '{"status":"completed","completed_at":"%s","checksum_verified":true,"restored_at":null}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$backup_root/backup-report.json.tmp"
mv "$backup_root/backup-report.json.tmp" "$backup_root/backup-report.json"
trap - EXIT INT TERM
printf 'Backup concluído: %s\n' "$target"
