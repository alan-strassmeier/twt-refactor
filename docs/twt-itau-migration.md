# Migração da cobrança TWT para Itaú

Data de corte: **04/12/2026**, pela data de emissão da fatura. A escolha do Itaú para a TWT exige também `ITAU_TWT_ENABLED=true`; sem isso, a TWT continua no Bradesco. A DSL não muda. O banco já gravado no registro de um boleto prevalece para consultas, PDF e liquidação, inclusive depois do corte.

## Configuração TWT separada da DSL

As variáveis `ITAU_*` existentes continuam pertencendo à DSL. Configure as seguintes variáveis para a TWT no ambiente da aplicação, sem copiar valores da DSL a menos que o Itaú confirme formalmente que a credencial atende aos dois beneficiários:

- `ITAU_TWT_CLIENT_ID`, `ITAU_TWT_CLIENT_SECRET`: credenciais OAuth da aplicação autorizada para a TWT.
- `ITAU_TWT_MTLS_CERT_BASE64`, `ITAU_TWT_MTLS_KEY_BASE64`: certificado e chave privada mTLS em base64; `ITAU_TWT_MTLS_KEY_PASSPHRASE` somente se a chave exigir senha.
- `ITAU_TWT_BENEFICIARY_ID`: agência (4), conta (7) e DAC (1), sem separadores; `ITAU_TWT_BOLETO_WALLET`: carteira com três dígitos.
- `ITAU_TWT_API_KEY`: somente se diferente do client ID; `ITAU_TWT_BENEFICIARY_NAME`: nome cadastrado no Itaú, se necessário.
- `ITAU_TWT_BOLETO_STAGE`: `validacao` para testes, `efetivacao` após homologação. `ITAU_TWT_BOLETO_SPECIES`, `ITAU_TWT_BOLETO_ACCEPTANCE` e `ITAU_TWT_BOLETO_SKIP_PRECHECK` são opcionais e devem ser alterados apenas conforme contrato/documentação.
- `BRUDAM_TWT_ITAU_BANK_ACCOUNT_ID`: ID interno da conta Itaú da TWT na Brudam, não o número bancário exibido. `BRUDAM_BANK_SLIP_PAYMENT_METHOD_ID` continua compartilhada para boleto.
- `ITAU_TWT_ENABLED`: manter ausente ou `false` até concluir autorização e testes. Para ativar, definir `true` no ambiente desejado.

Os URLs Itaú padrão são os mesmos já usados para a DSL. Somente se o Itaú informar endereços diferentes para a credencial TWT, configure `ITAU_TWT_TOKEN_URL`, `ITAU_TWT_API_BASE_URL`, `ITAU_TWT_QUERY_API_BASE_URL` e `ITAU_TWT_DETAIL_API_BASE_URL`.

## Antes da ativação

1. Confirmar com o Itaú a autorização da TWT para emissão e para as consultas de pagamento, inclusive a API de detalhe `boletoscash/v2` usada pela conciliação atual.
2. Validar token e certificado sem expor credenciais em logs; conferir ID do beneficiário e carteira com o Itaú.
3. Testar uma fatura TWT em `validacao`, sem registrar cobrança real, e conferir o beneficiário no retorno.
4. Confirmar o ID interno da nova conta TWT na Brudam e testar a prévia de liquidação com um boleto controlado pago.
5. Só depois mudar para `efetivacao` e habilitar `ITAU_TWT_ENABLED`. Monitorar os primeiros registros e baixas. Boletos antigos Bradesco permanecem no fluxo Bradesco.

Não armazene segredos, certificados, tokens ou dados completos de boletos no Git.

## Simulação antes do corte

Enquanto `ITAU_TWT_BOLETO_STAGE=validacao` (ou ausente), o modal de documentos
das faturas TWT por boleto apresenta **Validar Itaú TWT (teste)**. A ação envia
`POST /api/faturamento/boleto` com `{ "id": "12078", "action": "validate-twt-itau" }`,
exigindo sessão e mesma origem. O servidor força `validacao` mesmo que a variável
esteja em `efetivacao`; o navegador não escolhe a etapa. Confere a fatura e o
cadastro atuais, rejeitando DSL, faturas pagas, canceladas ou vencidas.

Esse teste usa as credenciais TWT e o POST de emissão Itaú, sem gravar registro
local, gerar PDF, enviar e-mail ou liquidar na Brudam. Pode ser feito antes de
04/12 com uma fatura que já tenha boleto Bradesco: o boleto salvo não é alterado.
O botão comum de gerar/abrir boleto e a regra de corte continuam inalterados.
O teste de validação não comprova efetivação nem consulta de um pagamento futuro.

## Diagnóstico de leitura autenticado

Com login na área de faturamento do deploy, acesse as etapas separadamente:

- `/api/faturamento/cobranca?route=twt-itau-diagnostic&step=authentication`: testa certificado e credenciais TWT no STS. Não devolve o token.
- `/api/faturamento/cobranca?route=twt-itau-diagnostic&step=list`: usa o mesmo diagnóstico e a mesma função `queryItauBankSlips` da DSL, no GET `https://boleto.api.itau.com/boleto/v1/boletos`, mas com credenciais e beneficiário TWT. Filtra a inclusão de hoje e devolve apenas a contagem. Não comprova autorização para emissão.
- `/api/faturamento/cobranca?route=twt-itau-diagnostic&step=cash-list`: teste separado do GET Cash Management. Seu resultado não substitui o teste de listagem v1 acima.
- `/api/faturamento/cobranca?route=twt-itau-diagnostic&step=detail&id=NUMERO_DA_FATURA`: GET de detalhe usando um boleto TWT já registrado. Sem `id`, escolhe uma amostra TWT compatível. Sem amostra, retorna `no_registered_sample`, sem usar um boleto DSL como substituto.

Nenhuma etapa emite boleto nem liquida na Brudam. HTTP 200 da rota indica somente que o diagnóstico executou; confira `ok`, `reason` e `upstreamStatus`. As configurações só são validadas no ambiente daquele deploy (Production ou Preview).
