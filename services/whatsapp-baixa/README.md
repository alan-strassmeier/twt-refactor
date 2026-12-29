# Baixa de entrega pelo WhatsApp no servidor próprio

Este serviço recebe o webhook da Meta, persiste cada evento antes de responder
`200`, processa a fila no PostgreSQL e mantém os comprovantes em armazenamento
privado por 30 dias. Ele é independente do adaptador da Vercel em
`api/whatsapp.mjs`.

## Componentes de produção

- aplicação: `whatsapp-baixa`, definida em `compose.whatsapp.yaml`;
- banco: PostgreSQL interno na rede Docker `twt_backend`;
- entrada pública: Cloudflare Tunnel `twt-cloudflared-whatsapp`;
- segredo: `/opt/twt/secrets/whatsapp-baixa.env`, fora do Git e com modo `600`;
- imagens: `/opt/twt/data/whatsapp-baixa`, fora do Git e com modo `700`;
- inicialização: `twt-whatsapp-stack.service`.

Não publique portas do PostgreSQL ou do Docker. O callback público deve apontar
somente para `/api/whatsapp` por HTTPS.

## Preparação

1. Crie o usuário e o banco da aplicação no PostgreSQL.
2. Crie `/opt/twt/secrets/whatsapp-baixa.env` a partir de
   `environment.example`, sem copiar valores reais para o repositório.
3. Crie `/opt/twt/data/whatsapp-baixa` e permita escrita apenas ao usuário do
   container.
4. Confirme que `twt-postgres`, a rede `twt_backend` e o container do túnel já
   existem.
5. Faça um backup do PostgreSQL antes de aplicar novas migrações.

As variáveis exigidas estão listadas, somente pelos nomes, em
`environment.example`. Em uma implantação inicial mantenha:

```text
WHATSAPP_DRY_RUN=true
WHATSAPP_ENFORCE_ALLOWLIST=true
WHATSAPP_ALLOW_ALL_SENDERS=false
```

## Build, migração e teste sem envio real

Na raiz do repositório:

```bash
docker compose -f compose.whatsapp.yaml build whatsapp-baixa whatsapp-migrate
docker compose -f compose.whatsapp.yaml --profile tools run --rm whatsapp-migrate
docker compose -f compose.whatsapp.yaml up -d whatsapp-baixa
docker compose -f compose.whatsapp.yaml ps
docker compose -f compose.whatsapp.yaml logs --tail 100 whatsapp-baixa
```

Valide os endpoints pela rede interna. `live` confirma o processo e `ready`
confirma também o acesso ao PostgreSQL:

```bash
app_container="$(docker compose -f compose.whatsapp.yaml ps -q whatsapp-baixa)"
docker exec "$app_container" \
  node -e "fetch('http://127.0.0.1:3000/health/live').then(async r=>{console.log(r.status,await r.text())})"
docker exec "$app_container" \
  node -e "fetch('http://127.0.0.1:3000/health/ready').then(async r=>{console.log(r.status,await r.text())})"
```

## Inicialização automática

Os arquivos versionados ficam em `deploy/whatsapp`. O instalador preserva os
arquivos anteriores em `/var/backups/twt-whatsapp-autostart`, valida a unidade e
habilita o serviço no boot:

```bash
sudo ./deploy/whatsapp/install-autostart.sh
```

O serviço espera o PostgreSQL ficar saudável, reconcilia a aplicação pelo
Compose e inicia o túnel. Uma falha é repetida pelo `systemd` após 15 segundos.

Validação:

```bash
systemctl is-enabled twt-whatsapp-stack.service
systemctl is-active twt-whatsapp-stack.service
journalctl -u twt-whatsapp-stack.service -n 100 --no-pager
docker inspect twt-postgres --format '{{.State.Health.Status}}'
docker compose -f compose.whatsapp.yaml ps
```

Um `GET` público para `/api/whatsapp` sem os parâmetros e o token de verificação
deve retornar `403`. Isso confirma alcance e rejeição segura; não é falha do
webhook.

## Ativação controlada

Depois do modo de simulação e da allowlist passarem nos testes:

1. faça backup do arquivo de segredos;
2. mantenha inicialmente um único número em `WHATSAPP_ALLOWED_SENDERS`;
3. altere `WHATSAPP_DRY_RUN=false`;
4. recrie somente `whatsapp-baixa`;
5. faça uma baixa controlada e confira fila, ocorrência, anexo e resposta;
6. somente após aprovação, use `WHATSAPP_ALLOW_ALL_SENDERS=true`.

Não execute `docker compose down`, não apague volumes e não mostre o conteúdo do
arquivo de segredos.

## Segurança dos comprovantes

O leitor usa `sharp >= 0.35.6` e bloqueia a operação nativa
`VipsForeignLoadSvg`. Antes de arquivar ou decodificar, aceita somente assinaturas
binárias de JPEG, PNG ou WebP; o nome e o MIME informados não liberam um arquivo
SVG. Os testes cobrem as fotos de exemplo, códigos girados e formatos raster,
além da recusa de SVG/XML e SVG comprimido. Não use mensagens reais como teste
de implantação: execute apenas o leitor local, sem chamar o processador da baixa.

## Avisos de conversa expirada

No serviço próprio, cada conversa iniciada guarda nome do perfil, telefone e
etapa pendente. Após 15 minutos sem nova atividade válida, o worker verifica a
expiração (a cada 30 segundos, sujeito ao tempo de processamento da fila).
Ele cria dois avisos persistentes: para o usuário, informando o que faltou e que
pode enviar nova mensagem para tentar novamente; e para
`WHATSAPP_TIMEOUT_ALERT_PHONE` (padrão `5551993162358`), com nome, telefone,
horários de início/timeout e etapa pendente. Concluir a baixa, detectar baixa
anterior, cancelar ou escolher atendimento humano fecha a tentativa sem alerta.
O menu após cancelamento não cria novo timeout sozinho. Mensagem duplicada
não renova o prazo. A manutenção não executa baixas nem consulta a Brudam.

Aplique a migração `003_conversation_timeouts.sql` pelo migrador antes de subir
a nova imagem. O healthcheck passa a exigir as tabelas de acompanhamento.
Não basta publicar na Vercel: o monitor roda no container `whatsapp-baixa`, com
PostgreSQL. O adaptador Redis/Vercel mantém o fluxo anterior, sem monitor.

Na ativação inicial, deixe `WHATSAPP_TIMEOUT_ALERT_TEMPLATE` vazio. O alerta
interno usa texto livre e depende de o destinatário ter enviado mensagem ao
número do bot nas últimas 24 horas. Uma mensagem enviada pelo próprio bot não
renova essa janela. O destinatário padrão é `5551993162358`.

Para não depender da janela, configure um template aprovado pela Meta em
`WHATSAPP_TIMEOUT_ALERT_TEMPLATE` e o idioma em
`WHATSAPP_TIMEOUT_ALERT_TEMPLATE_LANGUAGE` (padrão `pt_BR`). O corpo precisa
ter cinco parâmetros de texto, nesta ordem: nome, telefone, início da conversa,
horário do timeout e etapa pendente. Sem template, o envio usa mensagem de texto,
cuja aceitação depende da janela de atendimento e das regras da Meta.

Cada destinatário tem controle independente: envio aceito não é repetido se o
outro falhar. Rejeições transitórias explícitas (429/5xx) têm até oito tentativas.
Resultado de transporte incerto fica para conferência, sem reenvio automático.
O modo `WHATSAPP_DRY_RUN=true` ou respostas desabilitadas não dispara avisos.
Dados de tentativas fechadas e avisos finalizados são mantidos por 30 dias.

## Rollback

O rollback da aplicação não exige apagar tabelas ou imagens:

1. restaure o commit ou a imagem Docker anterior;
2. recrie somente o serviço `whatsapp-baixa`;
3. confira `/health/ready` e a fila antes de liberar tráfego.

Para reverter apenas a inicialização automática, restaure os dois arquivos do
último diretório em `/var/backups/twt-whatsapp-autostart`, execute
`systemctl daemon-reload` e reinicie a unidade. Se não havia configuração
anterior, desabilite a unidade e remova somente:

```text
/etc/systemd/system/twt-whatsapp-stack.service
/usr/local/sbin/twt-whatsapp-stack-start
```

Essa remoção não deve incluir containers, volumes, segredos, imagens ou dados do
PostgreSQL.
