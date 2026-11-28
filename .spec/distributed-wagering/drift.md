# Auditoria de desvio da spec aprovada

Base: `.spec/distributed-wagering/spec.md` (`STATUS: APPROVED`), `.spec/invariants.md` e implementação até o fechamento da etapa 10. A spec não foi alterada nesta auditoria. Os testes exercitam PostgreSQL e MiniStack reais.

## Achados corrigidos durante a revisão

| Spec | Achado | Correção e prova |
|---|---|---|
| §1.3/§2.3: ledger contínuo e saldo igual à soma | O trigger anterior aceitava um ledger cuja versão pulava números ou um crédito inicial sem `OPENING`. | `migrations/Migration202611280006.ts:7` exige continuidade e origem; `src/infrastructure/persistence/schema.integration.test.ts` tenta violar ambas as regras em PostgreSQL real. |
| §1.5: pendência expirada é terminal | Uma referência que chegasse depois do prazo ainda poderia liquidar a operação. | `src/domain/settle-wager.ts:38` verifica o prazo antes da referência; o teste HTTP cobre chegada tardia. |
| §1.3/§2.7: moeda, identidade e códigos de rejeição | O snapshot de uma rejeição por moeda divergente era reidratado na moeda do pedido; alguns `failureCode`s não correspondiam à taxonomia aprovada. | `src/application/process-wager.ts:81`, `src/application/get-wager-transaction.ts:56` e `src/domain/settle-wager.ts:31` preservam moeda da wallet e códigos estáveis; testes de domínio/HTTP cobrem o resultado. |
| §1.6/§2.4: falha transitória e concorrência | Deadlock podia virar erro genérico; endpoints financeiros não mapeavam indisponibilidade do PostgreSQL para `503`. | `src/application/process-wager.ts:224` e `src/infrastructure/http/wager.controller.ts:143` fazem retry limitado e resposta `503`; integração injeta SQLSTATE `40P01` e testa conexão indisponível. |
| §1.6/§2.5/§2.6: readiness, reconciliação e ordem por wallet | Readiness não verificava todas as filas configuradas; divergência de reconciliação não emitia log/métrica; publishers podiam inverter eventos da mesma wallet. | `src/infrastructure/http/health.controller.ts:8`, `src/infrastructure/http/wallet.controller.ts:76` e `src/infrastructure/workers/outbox-publisher.ts:44` corrigem os fluxos; `Migration202611280007` acrescenta posição persistida e testes exercitam ordem e takeover. |
| §1.7: ponto de extensão de identidade | Faltava um guard explícito nas rotas de domínio. | `src/infrastructure/http/provider-identity.guard.ts:6` está aplicado aos controllers de wallet e aposta; permanece permissivo apenas no perfil local aprovado. |
| §3.2/§4: morte após commit antes do ack | O teste anterior simulava a janela de falha sem matar um processo. | `src/infrastructure/processes/commit-before-ack.worker.ts:11` e o teste SQS matam um processo Bun real depois do commit, antes do ack; a redelivery mantém um único débito. |

## Diferenças ainda presentes

| Tipo | Spec | Implementação e impacto | Direção proposta |
|---|---|---|---|
| Organização | §2.1/§2.3 descrevem mapeamentos de entidades e repositórios MikroORM separados. | `src/application/process-wager.ts:112` e demais casos de uso fazem SQL parametrizado via `EntityManager`; as migrations são o contrato do schema. A atomicidade e os testes de banco estão preservados, mas a organização diverge. | Manter nesta entrega de dois dias; extrair repositórios e mapeamentos somente se houver ganho concreto de manutenção. |
| Contrato HTTP | §2.2 define `400 INVALID_PAYLOAD` para corpo acima de 64 KiB. | `src/main.ts:11` limita o JSON bruto a 64 KiB pelo parser Express, que responde `413`; `src/infrastructure/http/wager.controller.ts:64` também rejeita objeto de aposta acima do limite com `400`. Um cliente pode receber dois status diferentes conforme a forma do corpo. | Decidir se a spec aceita `413` ou se o parser deve mapear para o envelope de `400` em incremento futuro. |
| Encerramento SQS | §2.5 prevê devolver imediatamente a visibilidade de mensagem sem confirmação no shutdown. | `src/infrastructure/workers/sqs-wager-poller.ts:22` para de buscar e aguarda a operação ativa; `src/infrastructure/workers/sqs-wager-consumer.ts:232` depende do prazo de visibilidade/retry quando a operação não confirma. A mensagem é redeliverada, mas pode esperar até o timeout. | Adicionar devolução explícita se houver limite rígido de tempo de recuperação após shutdown. |
| Métricas | §2.6 descreve contador por status. | `src/infrastructure/http/metrics.controller.ts:34` consulta a quantidade atual persistida por status e expõe gauges. Isso retrata o estado atual, mas não a quantidade histórica de transições. | Manter os gauges e acrescentar contadores de transição se o monitoramento exigir ambos. |

Nenhuma diferença restante altera as invariantes financeiras enumeradas em `.spec/invariants.md`. O risco de exposição pública sem autenticação está no `SECURITY_REVIEW.md` e impede uso com dados reais.
