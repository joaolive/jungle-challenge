# Revisão técnica do código

Escopo: domínio financeiro, persistência, API e mensageria da implementação do desafio. A revisão procurou falhas de lógica, bordas, concorrência, contratos e recuperação após falha. Os três achados da primeira rodada nesta tabela foram resolvidos; a revisão completa posterior encontrou itens abertos na seção seguinte.

| ID e severidade | Evidência do problema | Correção e prova |
|---|---|---|
| REV-01 · Alta · confirmado | `src/domain/settle-wager.ts:38`: uma pendência podia liquidar depois do seu `expiresAt` quando a referência chegava tardiamente. Isso quebrava o estado terminal esperado para a expiração. | O prazo é verificado antes da referência; testes de domínio e HTTP provam rejeição permanente. |
| REV-02 · Média · confirmado | `src/infrastructure/http/health.controller.ts:8`: readiness usava nomes fixos e podia ignorar uma das filas configuradas. Uma instância podia informar `ready` sem a dependência real. | A verificação usa as três filas configuradas e consulta atributos SQS; teste HTTP cobre fila ausente. |
| REV-03 · Média · confirmado | `src/infrastructure/workers/outbox-publisher.ts:44`: dois publishers podiam reservar eventos posteriores da mesma wallet enquanto o primeiro ainda não estava publicado, invertendo a ordem no broker. | A migration `Migration202611280007` cria posição persistida; o claim exige que não haja evento anterior não publicado no agregado. Integração com MiniStack verifica a ordem sob claims concorrentes. |

Após os incrementos anteriores, `bun run typecheck` e 130 testes passaram no container com PostgreSQL e MiniStack. A comparação com a spec está em [.spec/distributed-wagering/drift.md](.spec/distributed-wagering/drift.md); riscos de segurança estão em [SECURITY_REVIEW.md](SECURITY_REVIEW.md).

## Revisão completa após o teste de carga — 28/11/2026

**3 achados abertos (2 altos, 1 médio).** Foram revisados domínio, casos de uso, controllers, mensageria, repositórios, migrations, scripts, testes e configuração. As correções abaixo ainda não foram feitas; o teste de carga exercita a API, enquanto as duas primeiras reproduções usaram SQL direto em um banco descartável.

### [REV-04] Ledger posterior pode creditar uma `LOSS` — Alta — confirmado

- **Onde:** `migrations/Migration202611280005.ts:82` e `migrations/Migration202611280006.ts:6`.
- **Evidência:** a validação entre transação e ledger dispara apenas em `INSERT/UPDATE` da transação. Um teste manual criou `LOSS PROCESSED` sem ledger, confirmou, e em outro commit elevou saldo/versão e anexou um crédito de 100 centavos à `LOSS`. O segundo `COMMIT` passou; a consulta retornou `LOSS | PROCESSED | 100 | 200`.
- **Problema:** o schema aceita lançamento para operação que não pode mover saldo, violando a invariável financeira mesmo com saldo e ledger reconciliados.
- **Sugestão:** validar tipo, status, moeda, direção e valor da transação também no `INSERT` do ledger, com regressão em commits separados.

### [REV-05] `OPENING` tardia pode ser registrada na versão 2 — Alta — confirmado

- **Onde:** `migrations/Migration202611280006.ts:19` e `migrations/Migration202611280005.ts:20`.
- **Evidência:** após confirmar wallet com saldo zero/versão 1, um segundo commit adicionou `OPENING`, crédito de 100 centavos e versão 2; o banco aceitou e retornou `OPENING | 2 | 2 | 100`.
- **Problema:** o crédito inicial deixa de ser atômico com a criação da wallet, contrariando a regra de `OPENING`.
- **Sugestão:** exigir ledger `OPENING` na versão 1 e impedir criação posterior de uma `OPENING`; testar ambos os commits no PostgreSQL.

### [REV-06] Worker pode expirar referência processada dentro do prazo — Média — confirmado

- **Onde:** `src/domain/settle-wager.ts:38` e `src/application/retry-pending-reference.ts:35`.
- **Evidência:** para `PENDING_REFERENCE`, `settleWager` compara `at >= expiresAt` antes de inspecionar o estado e `processedAt` da referência. Uma execução do domínio com referência processada às 23h, prazo às 24h e reavaliação às 25h retornou `REJECTED/REFERENCE_TIMEOUT`.
- **Problema:** uma demora do worker muda o resultado de uma referência válida. O teste existente cobre apenas a chegada tardia da referência, que deve continuar rejeitada.
- **Sugestão:** distinguir referência processada antes do prazo de referência processada depois dele, usando `processedAt`, e cobrir os dois cenários.

Não foram identificados outros bugs confirmados nesta revisão. A auditoria de segurança, com os achados próprios, está em [SECURITY_REVIEW.md](SECURITY_REVIEW.md).
