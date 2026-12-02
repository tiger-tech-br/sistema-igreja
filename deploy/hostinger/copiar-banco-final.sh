#!/usr/bin/env bash
set -euo pipefail
umask 077

die() { printf '%s\n' "$1" >&2; exit 1; }
[[ "$#" -eq 1 && "$1" == '--origem-sem-gravacoes' ]] || die 'Confirme que ninguém usará a origem até concluir e execute com --origem-sem-gravacoes.'

expected_directory='/opt/tigertech/sistema-igreja/deploy/hostinger'
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
[[ "$script_directory" == "$expected_directory" ]] || die 'Diretório de implantação inesperado. Nada foi iniciado.'
[[ "$(hostname -s)" == 'srv2162451' ]] || die 'Esta cópia final é exclusiva da VPS srv2162451.'
[[ "$EUID" -eq 0 ]] || die 'Abra o terminal administrativo da VPS para executar esta cópia.'
[[ -S /var/run/docker.sock ]] || die 'O Docker local da VPS não está disponível.'
for program in docker flock sha256sum cmp; do
  command -v "$program" >/dev/null 2>&1 || die 'Uma ferramenta necessária não está disponível. Nada foi instalado.'
done
export DOCKER_HOST='unix:///var/run/docker.sock'
unset DOCKER_CONTEXT
cd -- "$script_directory"

private_directory="$script_directory/.migration-private"
[[ -d "$private_directory" && ! -L "$private_directory" ]] || die 'O diretório privado da migração não foi encontrado.'
for item in .env .env.app .env.db .migration-private/source.env .migration-private/source.pgpass; do
  [[ -f "$item" && ! -L "$item" ]] || die 'Configuração privada ausente ou inválida. Nenhum arquivo foi substituído.'
done
[[ ! -L "$private_directory/copia-final.lock" ]] || die 'Arquivo de bloqueio inválido.'
exec 9>"$private_directory/copia-final.lock"
flock -n 9 || die 'Outra cópia final está em andamento.'
[[ ! -e "$private_directory/copia-final-concluida" && ! -L "$private_directory/copia-final-concluida" ]] || die 'A cópia final já foi concluída. Não a repita sobre um destino que pode ter recebido dados.'
grep -Eq '^PGSSLMODE=(require|verify-ca|verify-full)$' "$private_directory/source.env" || die 'A conexão de origem precisa exigir TLS.'
grep -Eq '^PGHOST=([a-z0-9-]+\.)+proxy\.rlwy\.net$' "$private_directory/source.env" || die 'A origem precisa ser o banco público do Railway.'

backup_directory="$private_directory/backups"
[[ ! -L "$backup_directory" ]] || die 'Diretório de backups inválido.'
mkdir -p -- "$backup_directory"
chmod 700 -- "$backup_directory"
run_directory="$(mktemp -d "$backup_directory/final-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
app_stopped=false
finish() {
  local status="$?"
  if [[ "$status" -ne 0 && "$app_stopped" == true ]]; then
    if "${compose[@]}" stop --timeout 30 app >>"$run_directory/parada-app.log" 2>&1; then
      printf '%s\n' 'A aplicação da igreja ficou parada. Revise os diagnósticos privados antes de reiniciar ou repetir a operação.' >&2
    else
      printf '%s\n' 'Não foi possível confirmar a parada da aplicação. Confira seu estado antes de qualquer outra ação.' >&2
    fi
  fi
  if [[ "$status" -ne 0 ]]; then printf 'Diagnósticos privados: %s\n' "$run_directory" >&2; fi
}
trap finish EXIT

compose=(docker compose -p sistema-igreja --env-file .env -f compose.yaml)
"${compose[@]}" config --quiet >"$run_directory/compose.log" 2>&1 || die 'A configuração da implantação precisa de revisão.'
db_id="$("${compose[@]}" ps -q db)"
app_id="$("${compose[@]}" ps -q app)"
[[ -n "$db_id" && "$db_id" != *$'\n'* && -n "$app_id" && "$app_id" != *$'\n'* ]] || die 'Banco e aplicação exclusivos da igreja precisam estar em execução.'
[[ "$(docker inspect --format '{{.Config.Image}}' "$db_id")" == 'postgres:18-bookworm' ]] || die 'A imagem do banco não corresponde à versão esperada.'
[[ "$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}' "$db_id")" == 'sistema-igreja_postgres_data' ]] || die 'O banco não usa o volume exclusivo esperado. Nada foi restaurado.'
[[ "$(docker inspect --format '{{.State.Health.Status}}' "$db_id")" == 'healthy' ]] || die 'O banco da igreja não está saudável.'

target_psql() { "${compose[@]}" exec -T db psql --no-password -X -U igreja -d igreja -At -v ON_ERROR_STOP=1 "$@"; }
[[ "$(target_psql -c "SELECT current_database() = 'igreja' AND current_user = 'igreja' AND current_setting('server_version_num')::int / 10000 = 18;" 2>"$run_directory/destino.log")" == t ]] || die 'A conexão de destino não corresponde ao banco esperado.'
source_run() {
  local entrypoint="$1"; shift
  docker run --rm -i --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 0:0 \
    --env-file "$private_directory/source.env" \
    --mount "type=bind,source=$private_directory/source.pgpass,target=/run/secrets/source.pgpass,readonly" \
    --mount "type=bind,source=$run_directory,target=/backup" \
    --entrypoint "$entrypoint" postgres:18-bookworm "$@"
}
validate_dump() {
  local archive="$1"
  [[ -f "$archive" && ! -L "$archive" && -s "$archive" ]] || die 'Um arquivo de cópia não foi gerado corretamente.'
  chmod 600 -- "$archive"
  "${compose[@]}" exec -T db pg_restore --no-password --list <"$archive" \
    >"$archive.list" 2>"$archive.validacao.log" || die 'Uma cópia não passou pela verificação de formato. Nenhuma restauração foi iniciada.'
  sha256sum -- "$archive" >"$archive.sha256"
}

# Conferir todas as tabelas públicas, o histórico de migrações e os valores das sequências.
cat >"$run_directory/conferencia.sql" <<'SQL'
SELECT format('SELECT %L || count(*)::text FROM %I.%I;', 'Tabela ' || schemaname || '.' || tablename || ': ', schemaname, tablename)
FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
\gexec
SELECT 'Migração: ' || name FROM public.app_migrations ORDER BY name;
SELECT 'Sequência ' || schemaname || '.' || sequencename || ': ' || coalesce(last_value::text, 'NULL')
FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename;
SELECT 'Membros: ' || count(*) FROM public.membros;
SELECT 'Administradores: ' || count(*) FROM public.administradores;
SELECT 'Presenças: ' || count(*) FROM public.acessos;
SQL

printf '%s\n' 'Criando a cópia final do Railway via TLS. A origem não será alterada.'
source_run pg_dump --no-password --format=custom --no-owner --no-acl --file=/backup/railway-final.dump \
  >"$run_directory/origem-saida.log" 2>"$run_directory/origem-erro.log" || die 'A cópia final da origem falhou. O destino não foi alterado.'
validate_dump "$run_directory/railway-final.dump"
source_run psql --no-password -X -At -v ON_ERROR_STOP=1 --file=- <"$run_directory/conferencia.sql" \
  >"$run_directory/origem-conferencia.txt" 2>"$run_directory/origem-conferencia.log" || die 'Não foi possível conferir os dados da origem. O destino não foi alterado.'

printf '%s\n' 'Parando somente a aplicação da igreja e salvando o estado anterior do destino.'
app_stopped=true
"${compose[@]}" stop --timeout 30 app >"$run_directory/parada-app.log" 2>&1 || die 'Não foi possível confirmar a parada da aplicação da igreja.'
[[ "$(docker inspect --format '{{.State.Running}}' "$app_id")" == false ]] || die 'A aplicação ainda está em execução. Nenhuma restauração foi iniciada.'
assert_no_other_sessions() {
  [[ "$(target_psql -c 'SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();' 2>"$run_directory/sessoes.log")" == 0 ]] || die 'Há outras conexões no destino. Feche-as e revise a situação antes de restaurar.'
}
assert_no_other_sessions
"${compose[@]}" exec -T db pg_dump --no-password -U igreja -d igreja --format=custom --no-owner --no-acl \
  >"$run_directory/destino-anterior.dump" 2>"$run_directory/backup-destino.log" || die 'O backup do destino falhou. Nenhuma restauração foi iniciada.'
validate_dump "$run_directory/destino-anterior.dump"
assert_no_other_sessions

# A substituição se limita à cópia inicial no banco igreja. Falhas revertem a transação.
printf '%s\n' 'Substituindo a cópia inicial pela cópia final em uma única transação.'
"${compose[@]}" exec -T db pg_restore --no-password -U igreja -d igreja \
  --clean --if-exists --no-owner --no-acl --exit-on-error --single-transaction \
  <"$run_directory/railway-final.dump" >"$run_directory/restauracao-saida.log" 2>"$run_directory/restauracao-erro.log" \
  || die 'A restauração falhou; sua transação foi revertida. Preserve os backups e revise os diagnósticos.'
target_psql --file=- <"$run_directory/conferencia.sql" >"$run_directory/destino-conferencia.txt" \
  2>"$run_directory/destino-conferencia.log" || die 'A restauração terminou, mas a conferência do destino falhou.'
cmp -s "$run_directory/origem-conferencia.txt" "$run_directory/destino-conferencia.txt" \
  || die 'A conferência divergiu entre origem e destino. A aplicação ficará parada para revisão.'

"${compose[@]}" up -d --no-deps --wait --wait-timeout 150 app >"$run_directory/inicio-app.log" 2>&1 \
  || die 'O banco foi conferido, mas a aplicação precisa de revisão antes de publicar.'
app_stopped=false
printf '%s\n' "$run_directory" >"$private_directory/copia-final-concluida"
printf '%s\n' 'Cópia final restaurada e aplicação da igreja saudável. Backups e conferências ficaram no diretório privado.'
printf '%s\n' 'O site ainda precisa da troca pública. Mantenha a origem sem gravações e preserve o Railway até concluir a migração.'
