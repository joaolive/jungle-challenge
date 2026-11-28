# Auditoria de desvio da spec aprovada

Base: `.spec/distributed-wagering/spec.md` (`STATUS: APPROVED`), `.spec/invariants.md` e implementação atual. A spec não foi alterada nesta auditoria. Os testes exercitam PostgreSQL e MiniStack reais.

## Achados corrigidos durante a revisão

| Spec | Achado | Correção e prova |
|---|---|---|
| §1.3/§2.3: ledger contínuo e saldo igual à soma | O trigger anterior aceitava um ledger cuja versão pulava números ou um crédito inicial sem `OPENING`. | `migrations/Migration202611280006.ts:7` exige continuidade e origem; `src/infrastructure/persistence/schema.integration.test.ts` tenta violar ambas as regras em PostgreSQL real. |
| §1.5: pendência expirada é terminal | Uma referência que chegasse depois do prazo ainda poderia liquidar a operação. | `src/domain/settle-wager.ts:38` verifica o prazo antes da referência; o teste HTTP cobre chegada tardia. |
| §1.3/§2.7: moeda, identidade e códigos de rejeição | O snapshot de uma rejeição por moeda divergente era reidratado na moeda do pedido; alguns `failureCode`s não correspondiam à taxonomia aprovada. | `ProcessWager`, `GetWagerTransaction` e `settle-wager` preservam moeda da wallet e códigos estáveis; testes de domínio/HTTP cobrem o resultado. |
| §1.6/§2.4: falha transitória e concorrência | Deadlock podia virar erro genérico; endpoints financeiros não mapeavam indisponibilidade do PostgreSQL para `503`. | `ProcessWager` e o controller de apostas fazem retry limitado e resposta `503`; integração injeta SQLSTATE `40P01` e testa conexão indisponível. |
| §1.6/§2.5/§2.6: readiness, reconciliação e ordem por wallet | Readiness não verificava todas as filas configuradas; divergência de reconciliação não emitia log/métrica; publishers podiam inverter eventos da mesma wallet. | Health, reconciliação e publisher corrigem os fluxos; `Migration202611280007` acrescenta posição persistida e testes exercitam ordem e takeover. |
| §1.7: ponto de extensão de identidade | Faltava um guard explícito nas rotas de domínio. | `provider-identity.guard.ts` está aplicado aos controllers de wallet e aposta; permanece permissivo nesta demonstração local. |
| §3.2/§4: morte após commit antes do ack | O teste anterior simulava a janela de falha sem matar um processo. | `src/infrastructure/processes/commit-before-ack.worker.ts:11` e o teste SQS matam um processo Bun real depois do commit, antes do ack; a redelivery mantém um único débito. |

## Desvios corrigidos nos incrementos finais

| Spec | Desvio encontrado | Correção e prova |
|---|---|---|
| §2.1/§2.3: mapeamentos e repositórios | Casos de uso acessavam SQL diretamente, sem entidades mapeadas. | `FinancialRepository` e `PostgresFinancialRepository` concentram leitura e escrita; cinco registros são mapeados em `financial-records.ts`. Um teste lê centavos acima de `Number.MAX_SAFE_INTEGER` sem perda. |
| §2.2: corpo HTTP até 64 KiB | O parser retornava `413`, fora do contrato. | `configure-http.ts` devolve `400 INVALID_PAYLOAD` com `correlationId`; integração envia JSON bruto acima do limite. |
| §2.5: encerramento SQS | Mensagem bloqueada podia aguardar o timeout da fila; long polling podia entregar uma mensagem durante o fechamento. | O poller cancela a busca, espera o prazo configurado e devolve visibilidade de trabalho não confirmado. Integração cobre lock do banco e entrega simultânea ao shutdown. |
| §2.6: contador por status | Só havia gauges do estado atual. | `/metrics` conta transições históricas na outbox persistida; integração verifica que `PENDING_REFERENCE` continua contado após transição terminal. |
| §1.1: formato e valores | Referência explícita `null` passava como ausente; valor zero em `BET` com wallet inexistente retornava `404`. | Parsers HTTP/SQS rejeitam referência nula e valores não positivos antes da busca da wallet; testes cobrem ambos os caminhos. |
| §2.5: hash da inbox | O digest era calculado de `{ idempotencyKey, businessHash }`. | Novas mensagens usam `{ messageId, type, data }` canônico. Digest de fixture e redelivery de registro legado são testados. |

## Desvios abertos após a revisão completa

| Spec/invariante | Local | Desvio e prova |
|---|---|---|
| §1.3/§2.3: `LOSS` e rejeição não têm ledger | `Migration202611280005.ts:82`, `Migration202611280006.ts:6` | A validação da transação só dispara quando ela muda. SQL em banco descartável anexou depois um crédito a `LOSS` concluída e o commit passou. Ver REV-04 em `CODE_REVIEW.md`. |
| §1.2/§2.3: `OPENING` nasce com a wallet | `Migration202611280006.ts:19` | SQL em banco descartável criou wallet zero e confirmou; outro commit registrou `OPENING` com ledger na versão 2. Ver REV-05. |
| §1.5: TTL só expira referência ausente ou ainda pendente | `src/domain/settle-wager.ts:38` | Uma referência processada dentro do prazo pode ser rejeitada se o worker acordar após o prazo. Ver REV-06. |

Os contadores históricos dependem da retenção da outbox; uma política futura de arquivamento precisará preservar os totais. A ausência de identidade foi aceita para a demonstração local e impede uso público ou com dados reais, conforme `SECURITY_REVIEW.md`.
