# Migração para a VPS Hostinger

Infraestrutura para `sistema-igreja.tigertech.dev.br`, sem alterações no layout. Em 02/12/2026, a cópia final do banco foi restaurada e conferida, a aplicação ficou saudável e o domínio foi publicado com HTTPS. O site, `/leitor/` e `/minha-credencial/` também responderam HTTP 200 em consultas externas. A página de login administrativo respondeu 200 e a API do leitor exigiu autenticação (401 sem login). A validação autenticada em aparelhos reais ainda precisa ser concluída. O arquivo Compose não cria nem modifica o proxy existente.

O escopo é a hospedagem do sistema e do banco na VPS. O envio de e-mails continua pelo Resend, com sua chave API, remetente e templates existentes.

A imagem `sistema-igreja-runtime:local` foi construída com sucesso na VPS a partir do commit `ad6f8d44005db8fc789ae0a7cc400fee80d03b64`. As mudanças posteriores nesta pasta configuram a execução, importação e publicação, sem exigir reconstruir essa imagem. Os arquivos privados de configuração já foram importados; a chave do Resend não precisa ser digitada novamente.

Depois da publicação, os aplicativos foram preparados na versão 1.4.1 para o novo endereço. Essa alteração exige recompilar os APKs e a imagem web: o leitor atualizado reconhece também os QR Codes antigos do endereço HTTPS exato do Railway, extrai somente seu identificador e registra no servidor novo. Não acessa a URL antiga, não aceita origens arbitrárias e não modifica a regra de presença. A interface web segue o próprio domínio. Os APKs instalados anteriormente continuam no Railway até serem substituídos e exigirão novo login ao mudar de servidor.

## Ambiente confirmado em 30/11/2026

- VPS `srv2162451`, IP `187.53.115.106`, Ubuntu 24.04, 1 vCPU e cerca de 3,8 GiB de RAM.
- Na consulta inicial: 2,9 GiB de memória disponíveis, 42 GB livres no disco e carga média baixa. São medições pontuais, não uma previsão dos horários de maior uso.
- PetCore e Beauty Barber Studio já executam em projetos Docker separados.
- O Caddy `petcore-validation-proxy-1` atende as portas públicas 80 e 443, na rede `petcore-validation_service` (não interna).
- Caddy 2.11.9, Docker Compose 5.7.1. Configuração JSON em `/etc/caddy/caddy.json`, montada como somente leitura no contêiner. O volume é `petcore_proxy_config_20261120`; no host, o diretório informado foi `/var/lib/docker/volumes/petcore_proxy_config_20261120/_data`.
- Banco de origem: PostgreSQL 18.6 no Railway, cerca de 8,6 MB no momento da consulta. A imagem de destino usa a mesma versão principal 18.

## Arquivos preparados

- `../../Dockerfile`: compila o CSS e as duas aplicações web com Node 24 e cria a imagem de execução com dependências de produção e usuário `node`. Android Studio não é necessário na VPS.
- `../../.dockerignore`: limita o contexto de construção, excluindo configurações privadas, dumps, backups e projetos Android.
- `compose.yaml`: projeto exclusivo `sistema-igreja`, com aplicação e PostgreSQL próprios. O banco não publica porta; a aplicação publica apenas `127.0.0.1:3100` para conferência local e usa o nome `sistema-igreja-app:3000` na rede do Caddy. O banco fica em rede interna, separada da rede de entrada.
- `.env.example`: modelo do identificador da imagem, sem segredos. `app.env.example` e `db.env.example` documentam os arquivos privados `.env.app` e `.env.db`, lidos pelo Compose no formato `raw` para preservar cifrões, aspas e barras dos valores. Essa opção exige Compose 2.30 ou superior (a VPS tem 5.7.1).
- `configurar-migracao.cjs`: recebe a configuração privada pela entrada padrão, gera uma senha exclusiva para o novo banco e prepara os arquivos com permissão `600`, sem sobrescrever configurações existentes. Os dados temporários de acesso à origem ficam na pasta privada `.migration-private` (`700`), excluída do Git e do contexto de construção. A conexão pública de origem exige TLS (`require`, `verify-ca` ou `verify-full`), sem fallback para texto aberto. Não imprime senhas ou tokens.
- `preparar-banco-inicial.sh`: conduz a primeira importação privada, inicia apenas o PostgreSQL da igreja, confere que o destino está vazio, salva um dump inicial via TLS e restaura em uma transação. Rejeita projeto, volume ou configuração privada preexistentes. O backup e os diagnósticos permanecem em diretório privado. O site não é iniciado por esse comando; a origem permanece disponível até a mudança definitiva.
- `copiar-banco-final.sh`: com a origem sem gravações, salva a cópia final e um backup do destino. Para somente a aplicação da igreja, substitui a cópia inicial em uma transação, compara tabelas, migrações e sequências e só então reinicia a aplicação. Não altera os arquivos privados de configuração nem a origem. Um marcador impede repetir a cópia depois do sucesso.
- `publicar-dominio.sh` e `publicar-dominio.cjs`: depois da cópia final, salvam backups privados do Caddy ativo e do arquivo de inicialização, preparam uma rota de host exato para a igreja e acrescentam o domínio à política TLS existente, preservando seus emissores. Exigem a estrutura conferida do Caddy 2.11.9 e igualdade semântica entre arquivo e ativo. Validam o candidato com o binário existente, aplicam com `If-Match` e persistem o JSON atomicamente no volume original, mantendo proprietário e permissões. O proxy não é reiniciado e seu mount permanece somente leitura. Uma falha não deve ser seguida de repetição forçada: conferir os diagnósticos privados.

Os limites iniciais são 512 MiB de memória e 0,5 CPU por serviço, com logs limitados. Devem ser acompanhados durante a validação. Os limites não se aplicam à construção da imagem; execute uma construção por vez e acompanhe os recursos.

O volume PostgreSQL é montado em `/var/lib/postgresql`, conforme a imagem oficial da versão 18. Não trocar a versão principal nem reutilizar volumes dos outros sistemas.

## Sequência de instalação

Na primeira preparação, o comando `bash deploy/hostinger/preparar-banco-inicial.sh`, executado a partir de `/opt/tigertech/sistema-igreja`, automatiza a configuração e a cópia inicial descritas nos passos 3 a 6. Quando solicitar **Configuração privada**, fornecer a linha do arquivo privado preparado no computador, exclusivamente no terminal. Não executar o script por pipe como `curl | bash`, pois ele precisa da entrada do terminal. Se falhar ou já houver estado criado, interromper e revisar o diagnóstico; não apagar volumes ou tentar forçar uma repetição. Essa cópia inicial não substitui a cópia final coordenada com as gravações na origem.

1. Confirmar o conteúdo estrutural da configuração JSON do Caddy sem divulgar senhas, cabeçalhos privados ou chaves. Definir a integração preservando os servidores e rotas existentes. O diretório montado é somente leitura dentro do contêiner; não alterar esse modo para integrar a igreja.
2. Transferir o código e uma cópia privada do banco por meio autenticado. A pasta de instalação deve ser exclusiva, e os caminhos reais devem ser confirmados antes da gravação. Não enviar segredos ou dumps para o GitHub ou para diretórios públicos.
3. Na pasta `deploy/hostinger` da cópia do código, executar o configurador privado com a imagem já construída e rede desativada. O conteúdo recebido é apenas dados JSON codificados em base64, nunca código; essa codificação não é criptografia e o conteúdo deve permanecer privado. Usar entrada padrão oculta no terminal, não argumento, variável de ambiente do contêiner ou histórico de comandos. Preservar as configurações de sessão, privacidade e e-mail. Depois, conferir com `docker compose --env-file .env -f compose.yaml config --quiet`. Não publicar a saída completa de `config`, que pode incluir segredos.
4. Obter um dump PostgreSQL 18 em formato custom, com `--no-owner --no-acl`. Verificar a cópia e seu hash. Antes da mudança definitiva, interromper novas gravações na origem e gerar a cópia final para evitar perder registros feitos após um backup inicial.
5. Iniciar **apenas o banco**: `docker compose --env-file .env -f compose.yaml up -d db`. Aguardar ficar saudável. Confirmar que é o banco exclusivo da igreja e que está vazio antes de restaurar.
6. Restaurar integralmente com `pg_restore --no-owner --no-acl --exit-on-error --single-transaction`, preservando tabelas, dados, sequências, identificadores e `app_migrations`. Na cópia inicial automatizada, `--clean --if-exists` só é usado após conferir duas vezes que o esquema público do banco novo não contém relações. Não executar seed, criar outro administrador ou gerar novas matrículas para membros existentes.
7. Construir e iniciar apenas a aplicação da igreja: `docker compose --env-file .env -f compose.yaml build app` e, depois, `docker compose --env-file .env -f compose.yaml up -d app`. O `npm start` executa as migrações existentes antes do servidor.
8. Conferir `docker compose --env-file .env -f compose.yaml ps`, a resposta em `http://127.0.0.1:3100/` e os dados restaurados. Ensaios de presença e cadastro devem usar identidades de teste autorizadas, sem alterar contas reais.
9. Criar no DNS autoritativo do domínio o registro A `sistema-igreja` → `187.53.115.106`. O DNS consultado aponta para o Registro.br. Não substituir os registros do PetCore, Beauty Barber Studio, e-mail ou domínio principal; conferir possíveis registros AAAA conflitantes desse mesmo subdomínio.
10. Executar as etapas finais descritas abaixo. Manter o volume e os certificados existentes. Não parar o Caddy ou os outros projetos.
11. Conferir HTTPS, login administrativo e de membro, envio de e-mail, presenças, perfis, acesso do leitor/PWA pelo Safari e os sites dos outros projetos.
12. Gerar e instalar os dois APKs 1.4.1 com o novo endereço (`VITE_SERVER_URL=https://sistema-igreja.tigertech.dev.br`), mantendo a assinatura e aumentando suas versões. Os APKs já instalados ainda apontam para o Railway. O novo endereço exige novo login por causa do vínculo da sessão salva com o servidor.
13. Reconstruir a imagem da aplicação para disponibilizar a compatibilidade dos QR Codes antigos também no leitor web/PWA. O leitor 1.4.1 aceita a origem antiga exata; QR Codes gerados no novo servidor usam o `APP_URL` novo. Testar QR antigo e novo antes de encerrar o Railway.
14. Configurar e testar backup recorrente do banco da igreja, com cópia protegida fora desta VPS e teste de restauração. Após validar a migração completa e preservar uma cópia final recuperável, encerrar os serviços e a cobrança do Railway.

Em falha antes da mudança, manter o serviço de origem. Depois de permitir gravações na VPS, não voltar ao banco antigo sem reconciliar os registros novos. Não usar `docker compose down -v`, remover volumes ou executar operações globais de limpeza durante esta migração.

## Cópia final e publicação

A consulta ativa de 02/12/2026 confirmou HTTP 200 na API local do Caddy: servidor `srv0` em `:443`, somente o host `petcore.tigertech.dev.br` e uma política ACME para esse mesmo domínio. O DNS A da igreja já foi configurado para a VPS. A consulta usa `node:http`, com `Host` e `Origin` de `localhost:2019`: `fetch` envia `Sec-Fetch-Mode` sem `Origin` e foi recusado pelo Caddy com HTTP 403.

Os dois scripts abaixo são exclusivos da VPS `srv2162451`, executados como administrador em `/opt/tigertech/sistema-igreja`. O usuário confirmou que ninguém fará cadastros, alterações ou leituras na origem durante a troca. Manter esse intervalo até validar o destino; não instalar os novos APKs para uso antes de concluí-lo.

```bash
cd /opt/tigertech/sistema-igreja &&
bash deploy/hostinger/copiar-banco-final.sh --origem-sem-gravacoes &&
bash deploy/hostinger/publicar-dominio.sh
```

O primeiro script salva dumps e conferências em `.migration-private/backups/final-*`, com acesso privado. A comparação é feita antes de reiniciar o app, pois sessões e outros dados operacionais podem mudar após a inicialização. Falhas depois da parada mantêm somente o app da igreja parado, preservando os backups e o diagnóstico. Não apaga banco ou volume e não altera o Resend. O segundo script exige o marcador de sucesso da cópia final, salva os arquivos do Caddy em `.migration-private/caddy-*`, valida e aplica a nova rota e verifica HTTPS com validação normal do certificado, além das respostas dos outros dois sistemas.

Se houver falha após aplicar a rota, não repetir a cópia final nem voltar ao banco antigo automaticamente: a VPS pode ter recebido dados. A API e o arquivo não formam uma transação única; o script confere ambos e interrompe se detectar divergência, preservando os snapshots para análise. O Railway permanece intacto até concluir também login, e-mails, presença, atualização dos APKs e compatibilidade dos QR Codes antigos.

## Referências

- [Redes entre projetos Compose](https://docs.docker.com/compose/how-tos/networking/)
- [Imagem PostgreSQL e diretório de dados da versão 18](https://hub.docker.com/_/postgres)
- [Validação e recarga do Caddy](https://caddyserver.com/docs/command-line)
- [API e controle de concorrência do Caddy](https://caddyserver.com/docs/api#concurrent-config-changes)
