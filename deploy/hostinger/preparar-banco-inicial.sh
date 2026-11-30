#!/usr/bin/env bash
set -euo pipefail
umask 077

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

trap 'unset private_payload' EXIT

expected_directory='/opt/tigertech/sistema-igreja/deploy/hostinger'
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
[[ "$script_directory" == "$expected_directory" ]] || die 'Diretório de implantação inesperado. Nada foi iniciado.'
[[ "$(hostname -s)" == 'srv2162451' ]] || die 'Esta preparação é exclusiva da VPS srv2162451.'
[[ "$EUID" -eq 0 ]] || die 'Abra o terminal administrativo da VPS para executar esta preparação.'
[[ -S /var/run/docker.sock ]] || die 'O Docker local da VPS não está disponível.'
command -v docker >/dev/null 2>&1 || die 'Docker não encontrado. Nada foi instalado.'

# O destino é o daemon local, independentemente de contextos do terminal.
export DOCKER_HOST='unix:///var/run/docker.sock'
unset DOCKER_CONTEXT
cd -- "$script_directory"

docker image inspect sistema-igreja-runtime:local >/dev/null 2>&1 || die 'A imagem da igreja ainda não está disponível nesta VPS.'
docker network inspect petcore-validation_service >/dev/null 2>&1 || die 'A rede de entrada confirmada não foi encontrada.'
docker compose version >/dev/null 2>&1 || die 'Docker Compose não está disponível.'

existing_project="$(docker ps -a --filter 'label=com.docker.compose.project=sistema-igreja' --format '{{.ID}}')"
[[ -z "$existing_project" ]] || die 'Já existem contêineres do projeto da igreja. Interrompido para preservar o que existe.'
if docker volume inspect sistema-igreja_postgres_data >/dev/null 2>&1; then
  die 'Já existe um volume de banco da igreja. Interrompido sem substituir seus dados.'
fi
for item in .env .env.app .env.db .migration-private; do
  [[ ! -e "$item" && ! -L "$item" ]] || die 'Já existe configuração privada neste destino. Nenhum arquivo foi substituído.'
done
[[ -f configurar-migracao.cjs && ! -L configurar-migracao.cjs ]] || die 'O configurador da migração não foi encontrado.'

printf '%s\n' 'Cole a linha do arquivo privado somente quando solicitado. A entrada ficará oculta.'
IFS= read -r -s -p 'Configuração privada: ' private_payload
printf '\n'
[[ -n "$private_payload" ]] || die 'A configuração privada não foi informada.'
printf '%s' "$private_payload" | docker run --rm -i \
  --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --user 0:0 \
  --mount "type=bind,source=$script_directory,target=/setup" \
  --entrypoint node sistema-igreja-runtime:local \
  /setup/configurar-migracao.cjs /setup
unset private_payload

compose=(docker compose -p sistema-igreja --env-file .env -f compose.yaml)
private_directory="$script_directory/.migration-private"
[[ -d "$private_directory" && ! -L "$private_directory" ]] || die 'O diretório privado da migração não foi criado corretamente.'
grep -Eq '^PGSSLMODE=(require|verify-ca|verify-full)$' "$private_directory/source.env" || die 'A conexão de origem precisa exigir criptografia.'

"${compose[@]}" config --quiet
printf '%s\n' 'Iniciando apenas o banco exclusivo da igreja.'
"${compose[@]}" up -d --wait --wait-timeout 120 db

assert_empty_database() {
  local relation_count
  if ! relation_count="$("${compose[@]}" exec -T db psql --no-password -U igreja -d igreja -At -v ON_ERROR_STOP=1 \
    -c "SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace;" \
    2>"$private_directory/verificacao-banco.log")"; then
    die 'Não foi possível verificar o banco de destino. Diagnóstico mantido no diretório privado.'
  fi
  [[ "$relation_count" == '0' ]] || die 'O banco de destino não está vazio. A restauração foi interrompida sem apagar dados.'
}

assert_empty_database
backup_directory="$private_directory/backups"
mkdir -m 700 -- "$backup_directory"
dump_file="$backup_directory/igreja-inicial.dump"

printf '%s\n' 'Criando uma cópia inicial criptografada em trânsito, sem alterar o banco de origem.'
if ! docker run --rm --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --user 0:0 \
  --env-file "$private_directory/source.env" \
  --mount "type=bind,source=$private_directory/source.pgpass,target=/run/secrets/source.pgpass,readonly" \
  --mount "type=bind,source=$backup_directory,target=/backup" \
  --entrypoint pg_dump postgres:18-bookworm \
  --no-password --format=custom --no-owner --no-acl --file=/backup/igreja-inicial.dump \
  >"$private_directory/copia-inicial-saida.log" 2>"$private_directory/copia-inicial-erro.log"; then
  die 'A cópia da origem falhou. O banco de destino permanece sem restauração; os diagnósticos são privados.'
fi
[[ -f "$dump_file" && ! -L "$dump_file" && -s "$dump_file" ]] || die 'O arquivo de cópia não foi gerado corretamente.'
chmod 600 -- "$dump_file"
if ! "${compose[@]}" exec -T db pg_restore --no-password --list <"$dump_file" \
  >/dev/null 2>"$private_directory/validacao-copia.log"; then
  die 'A cópia não passou pela verificação de formato. Nenhuma restauração foi feita.'
fi
sha256sum -- "$dump_file" >"$backup_directory/igreja-inicial.sha256"

# A limpeza abaixo pertence apenas à restauração do banco novo e vazio.
# Não há exclusão de banco, volume ou registros da origem.
assert_empty_database
printf '%s\n' 'Restaurando a cópia inicial no banco novo da igreja.'
if ! "${compose[@]}" exec -T db pg_restore --no-password -U igreja -d igreja \
  --clean --if-exists --no-owner --no-acl --exit-on-error --single-transaction \
  <"$dump_file" >"$private_directory/restauracao-saida.log" 2>"$private_directory/restauracao-erro.log"; then
  die 'A restauração falhou e sua transação foi revertida. Os diagnósticos foram preservados no diretório privado.'
fi

if ! "${compose[@]}" exec -T db psql --no-password -U igreja -d igreja -At -v ON_ERROR_STOP=1 \
  -c "SELECT 'Membros: ' || count(*) FROM public.membros; SELECT 'Administradores: ' || count(*) FROM public.administradores; SELECT 'Presenças: ' || count(*) FROM public.acessos;" \
  2>"$private_directory/verificacao-restauracao.log"; then
  die 'A cópia foi restaurada, mas a conferência das tabelas precisa de revisão. Diagnóstico mantido em arquivo privado.'
fi
printf '%s\n' 'Cópia inicial restaurada. O site ainda não foi publicado e a origem continua em funcionamento.'
printf '%s\n' 'Será necessária uma cópia final coordenada antes de encerrar o Railway.'
