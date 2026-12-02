#!/usr/bin/env bash
set -euo pipefail
umask 077

die() { printf '%s\n' "$1" >&2; exit 1; }
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
[[ "$script_directory" == '/opt/tigertech/sistema-igreja/deploy/hostinger' ]] || die 'Diretório de implantação inesperado.'
[[ "$(hostname -s)" == 'srv2162451' && "$EUID" -eq 0 ]] || die 'Esta publicação é exclusiva do terminal administrativo da VPS srv2162451.'
[[ -S /var/run/docker.sock ]] || die 'Docker local indisponível.'
for program in docker flock curl cmp; do
  command -v "$program" >/dev/null 2>&1 || die 'Uma ferramenta necessária não está disponível.'
done
export DOCKER_HOST='unix:///var/run/docker.sock'
unset DOCKER_CONTEXT
cd -- "$script_directory"
proxy='petcore-validation-proxy-1'
private_directory="$script_directory/.migration-private"
[[ -d "$private_directory" && ! -L "$private_directory" ]] || die 'Diretório privado não encontrado.'
[[ -f publicar-dominio.cjs && ! -L publicar-dominio.cjs ]] || die 'Publicador não encontrado.'

# Serializa as publicações deste projeto sem interromper o proxy compartilhado.
[[ ! -L "$private_directory/publicacao.lock" ]] || die 'Arquivo de bloqueio inesperado.'
exec 9>"$private_directory/publicacao.lock"
flock -n 9 || die 'Já há uma publicação da igreja em andamento.'
docker image inspect sistema-igreja-runtime:local >/dev/null
docker inspect "$proxy" --format '{{.State.Running}}' | grep -qx true || die 'O proxy não está ativo.'
docker exec "$proxy" caddy version | grep -q '^v2\.11\.9 ' || die 'A versão do Caddy mudou. Revisar antes de publicar.'
mount_name="$(docker inspect "$proxy" --format '{{range .Mounts}}{{if eq .Destination "/etc/caddy"}}{{.Name}}{{end}}{{end}}')"
[[ "$mount_name" == 'petcore_proxy_config_20261120' ]] || die 'O volume da configuração não corresponde ao confirmado.'
compose=(docker compose -p sistema-igreja --env-file .env -f compose.yaml)
[[ "$("${compose[@]}" ps -q app)" == "$(docker inspect sistema-igreja-app-1 --format '{{.Id}}')" ]] || die 'Aplicação de destino inesperada.'
[[ "$(docker inspect sistema-igreja-app-1 --format '{{.State.Health.Status}}')" == healthy ]] || die 'A aplicação da igreja precisa estar saudável antes da publicação.'
[[ -f "$private_directory/copia-final-concluida" && ! -L "$private_directory/copia-final-concluida" ]] || die 'Conclua primeiro a cópia final do banco antes de publicar.'

work_directory="$(mktemp -d "$private_directory/caddy-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
helper() {
  local mode="$1" volume_access="$2"
  local -a config_mount=(--mount "type=volume,source=$mount_name,target=/caddy$volume_access")
  docker run --rm --read-only --user 0:0 --cap-drop ALL \
    --cap-add CHOWN --cap-add FOWNER --cap-add DAC_OVERRIDE --security-opt no-new-privileges:true \
    --network "container:$proxy" \
    "${config_mount[@]}" \
    --mount "type=bind,source=$script_directory/publicar-dominio.cjs,target=/publicar.cjs,readonly" \
    --mount "type=bind,source=$work_directory,target=/work" \
    --entrypoint node sistema-igreja-runtime:local /publicar.cjs "$mode"
}

helper preparar ',readonly'
printf '%s\n' 'Validando o candidato com o Caddy existente, sem reiniciar os sites.'
if ! docker exec -i "$proxy" caddy validate --config - \
  <"$work_directory/candidato.json" >"$work_directory/validacao.log" 2>&1; then
  die 'O candidato não passou pela validação. Nenhuma configuração ativa foi alterada; diagnóstico privado preservado.'
fi
helper aplicar ''

# O mount confirmado é um diretório; conferir também a visão do próprio proxy.
docker exec "$proxy" cat /etc/caddy/caddy.json >"$work_directory/conferencia-disco.json"
cmp -s "$work_directory/candidato.json" "$work_directory/conferencia-disco.json" || die 'A persistência dentro do proxy precisa de revisão.'
printf '%s\n' 'Aguardando a emissão do certificado do novo domínio.'
if ! curl --fail --silent --show-error --retry 8 --retry-all-errors --retry-delay 3 \
  --connect-timeout 5 --max-time 15 --retry-max-time 60 \
  --resolve sistema-igreja.tigertech.dev.br:443:127.0.0.1 \
  -o /dev/null -w 'Igreja HTTPS %{http_code}\n' \
  https://sistema-igreja.tigertech.dev.br/ 2>"$work_directory/https-igreja.log"; then
  die 'A rota foi configurada, mas o certificado ainda não respondeu corretamente. Não repetir a publicação; revisar a emissão.'
fi
curl --fail --silent --show-error --connect-timeout 5 --max-time 15 \
  --resolve petcore.tigertech.dev.br:443:127.0.0.1 \
  -o /dev/null -w 'PetCore HTTPS %{http_code}\n' https://petcore.tigertech.dev.br/
curl --fail --silent --show-error --connect-timeout 5 --max-time 15 \
  -o /dev/null -w 'Beauty Barber local HTTP %{http_code}\n' http://127.0.0.1:18080/
printf '%s\n' 'Publicação concluída. O Railway ainda não foi removido.'
