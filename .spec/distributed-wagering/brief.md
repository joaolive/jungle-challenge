STATUS: APPROVED

# Brief: processador distribuído de apostas

## Problema

Construir do zero, em dois dias, um serviço que aceite operações de aposta por HTTP e SQS e mantenha correção financeira com entregas duplicadas, fora de ordem e concorrentes. O contrato e as regras vêm de `desafio.md`.

## Objetivo

Entregar um projeto executável por Docker Compose, verificável com PostgreSQL e LocalStack reais, com domínio encapsulado, API, workers, migrations, testes e documentação. O fluxo será dividido em commits pequenos, cada um com um resultado observável e um critério de aceite.

## Fora de escopo nesta entrega

- IdP em execução: haverá ponto de extensão para identidade do provedor e desenho de OIDC em `ARCHITECTURE.md`.
- Diferenciais opcionais: ledger de partidas dobradas, OpenTelemetry, dashboard e teste de carga.
- Reversão parcial e moedas além das necessárias aos testes; o modelo continua multi-moeda.

## Casos de uso

1. Criar wallet com saldo inicial e lançamento `OPENING` atômicos.
2. Consultar wallet, ledger com cursor, transação por ID interno/externo e reconciliação.
3. Submeter `BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK` por HTTP com idempotência persistente e resposta original em replay.
4. Receber a mesma operação por SQS, deduplicar via inbox e confirmar a mensagem após commit.
5. Reprocessar referências ausentes, expirar pendências e emitir eventos por outbox.
6. Recuperar de falhas de processo, banco ou SQS sem saldo negativo, débito duplicado nem evento confirmado perdido.

## Restrições e escolhas iniciais

- Stack obrigatória do enunciado; MikroORM por preferência declarada no desafio.
- `Money` imutável com centavos em `bigint` no domínio e em colunas `bigint` no PostgreSQL; strings decimais nos contratos. Valor e saldo ficam no intervalo de `bigint` assinado, validado antes de persistir.
- Lock pessimista da linha da wallet durante a decisão financeira; wallets distintas progridem em paralelo. O domínio calcula saldo e versão; constraints e triggers no PostgreSQL rejeitam estados inválidos mesmo com múltiplas instâncias.
- Hash SHA-256 de JSON canônico contendo apenas campos de negócio. Idempotency key do header é a chave de verdade.
- Outbox com claim temporário no banco e `eventId` estável; consumidores devem deduplicar eventos, pois SQS e publishers podem redeliver.
- HTTP: 400 entrada inválida, 409 conflito, 422 rejeição de negócio, 202 pendente, 200/201 sucesso, 503 infraestrutura transitória. O mapeamento exato constará na spec.
- `BET`, `WIN`, `REFUND` e `ROLLBACK` exigem valor positivo; `LOSS` não movimenta saldo. Uma referência pode ter só uma reversão `PROCESSED`, mesmo entre tipos; uma rejeição anterior não consome esse direito. `ROLLBACK(REFUND)` é permitido, mas não reabre a `BET` para outra reversão direta.
- Referência não encontrada ou ainda pendente mantém a dependente em `PENDING_REFERENCE`; referência terminal não processada gera rejeição. `WIN` sem referência é permitido; se vier com referência, exige uma `BET` processada da mesma rodada.
- Repetir `(providerId, externalTransactionId)` com outra idempotency key é conflito. Replay de operação terminal retorna seu resultado persistido e o saldo observado; operação pendente que se tornou terminal retorna o resultado terminal.

## Perguntas abertas para a spec

- Limite/TTL e backoff de `PENDING_REFERENCE` (proposta: TTL de 24h, backoff de 5s até 5min).
- Tamanho máximo dos identificadores e do payload SQS.
- Formato exato do cursor opaco e da resposta em estados pendentes/rejeitados.
- `FAILED` permanece no modelo, sem entrada automática nesta versão; falhas transitórias e mensagens inválidas seguem os caminhos da spec.

Essas escolhas serão fechadas na spec antes do código de implementação.
