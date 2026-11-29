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

## Desvios corrigidos após a revisão completa

| Spec/invariante | Desvio encontrado | Correção e prova |
|---|---|---|
| §1.3/§2.3: `LOSS` e rejeição não têm ledger | A validação da transação só disparava quando ela mudava; SQL direto anexava depois crédito a `LOSS` concluída. | `Migration202611280008` valida cada novo lançamento contra a transação processada, incluindo tipo, direção, moeda, valor e saldo. Regressão PostgreSQL exige rejeição no segundo commit. Ver REV-04 em `CODE_REVIEW.md`. |
| §1.2/§2.3: `OPENING` nasce com a wallet | SQL direto confirmava wallet zero e depois registrava `OPENING` e ledger na versão 2. | O novo trigger exige versão 1 no ledger de `OPENING`; regressão PostgreSQL separa os dois commits e exige rejeição do segundo. Ver REV-05. |
| §1.5: TTL só expira referência ausente ou ainda pendente | Uma referência processada dentro do prazo podia ser rejeitada se o worker acordasse depois. | `settleWager` considera `processedAt` da referência. Testes de domínio e HTTP cobrem referência processada antes e depois do prazo. Ver REV-06. |

## Desvios corrigidos na revisão geral

| Spec/invariante | Desvio encontrado | Correção e prova |
|---|---|---|
| §1.4/§2.3: resultado e chave persistem | `DELETE` de `LOSS` ou rejeição removia transação sem ledger e liberava a chave de idempotência. | `Migration202611280009` bloqueia a exclusão de qualquer transação financeira; integração PostgreSQL verifica os dois estados. |
| §1.4: replay concorrente é estável | Um commit entre a leitura por chave e a leitura por ID externo produzia conflito para um replay idêntico. | `ProcessWager` compara chave e hash também no registro externo; regressão HTTP reproduz a janela. |
| §1.3/§2.3: ledger append-only | `TRUNCATE` ignorava trigger de `UPDATE/DELETE` por linha e apagava o ledger. | `Migration202611280010` bloqueia `TRUNCATE`; teste PostgreSQL real cobre a operação. |
| §1.2/§2.6: cursor não salta lançamentos | `Date` eliminava microssegundos do timestamp usado na paginação. | O adaptador preserva o timestamp UTC com seis casas; integração prova paginação correta para dois lançamentos no mesmo milissegundo. |
| §2.6: readiness com timeout curto | O probe PostgreSQL podia permanecer pendente indefinidamente. | `/health/ready` limita a espera a dois segundos e responde `503`; teste injeta probe pendurado. |
| §2.5: filas configuradas | Scripts de setup e checagem usavam nomes fixos diferentes da configuração dos workers. | Scripts e Compose propagam as mesmas variáveis; teste MiniStack valida filas customizadas e redrive. |
| §4: 50 envios simultâneos da mesma `BET` | A carga anterior enviava 50 replays com concorrência 24; o teste HTTP de 50 requisições simultâneas usava `LOSS`. | A integração HTTP agora dispara 50 `BET` em `Promise.all` e verifica uma transação, um débito, saldo e reconciliação no PostgreSQL real. |
| §2.6: correlação dos logs SQS | O consumidor gerava um `correlationId` para o caso de uso, mas não o registrava nos logs do recebimento. | O mesmo ID acompanha o processamento, as falhas, o envio à DLQ e o heartbeat; os logs continuam sem payload financeiro. |

Os contadores históricos dependem da retenção da outbox; uma política futura de arquivamento precisará preservar os totais. A ausência de identidade foi aceita para a demonstração local e impede uso público ou com dados reais, conforme `SECURITY_REVIEW.md`.
