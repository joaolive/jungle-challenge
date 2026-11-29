# Revisão técnica do código

Escopo: domínio financeiro, persistência, API e mensageria da implementação do desafio. A revisão procurou falhas de lógica, bordas, concorrência, contratos e recuperação após falha. Os achados das duas rodadas foram corrigidos e verificados.

| ID e severidade | Evidência do problema | Correção e prova |
|---|---|---|
| REV-01 · Alta · confirmado | `src/domain/settle-wager.ts:38`: uma pendência podia liquidar depois do seu `expiresAt` quando a referência chegava tardiamente. Isso quebrava o estado terminal esperado para a expiração. | O prazo é verificado antes da referência; testes de domínio e HTTP provam rejeição permanente. |
| REV-02 · Média · confirmado | `src/infrastructure/http/health.controller.ts:8`: readiness usava nomes fixos e podia ignorar uma das filas configuradas. Uma instância podia informar `ready` sem a dependência real. | A verificação usa as três filas configuradas e consulta atributos SQS; teste HTTP cobre fila ausente. |
| REV-03 · Média · confirmado | `src/infrastructure/workers/outbox-publisher.ts:44`: dois publishers podiam reservar eventos posteriores da mesma wallet enquanto o primeiro ainda não estava publicado, invertendo a ordem no broker. | A migration `Migration202611280007` cria posição persistida; o claim exige que não haja evento anterior não publicado no agregado. Integração com MiniStack verifica a ordem sob claims concorrentes. |

Na primeira rodada, `bun run typecheck` e 130 testes passaram no container com PostgreSQL e MiniStack. A comparação com a spec está em [.spec/distributed-wagering/drift.md](.spec/distributed-wagering/drift.md); riscos de segurança estão em [SECURITY_REVIEW.md](SECURITY_REVIEW.md).

## Revisão completa após o teste de carga — 28/11/2026

**3 achados corrigidos (2 altos, 1 médio).** Foram revisados domínio, casos de uso, controllers, mensageria, repositórios, migrations, scripts, testes e configuração. O teste de carga exercita a API; as duas primeiras reproduções usaram SQL direto em um banco descartável.

### [REV-04] Ledger posterior podia creditar uma `LOSS` — Alta — corrigido

- **Onde:** `migrations/Migration202611280005.ts:82` e `migrations/Migration202611280006.ts:6`.
- **Evidência original:** a validação entre transação e ledger disparava apenas em `INSERT/UPDATE` da transação. Um teste manual criou `LOSS PROCESSED` sem ledger, confirmou, e em outro commit elevou saldo/versão e anexou um crédito de 100 centavos à `LOSS`. O segundo `COMMIT` passou; a consulta retornou `LOSS | PROCESSED | 100 | 200`.
- **Problema original:** o schema aceitava lançamento para operação que não pode mover saldo, violando a invariável financeira mesmo com saldo e ledger reconciliados.
- **Correção e prova:** `Migration202611280008` valida tipo, status, moeda, direção, valor e saldo da transação por trigger diferido em cada `INSERT` do ledger. Também recusa a migration se houver lançamentos antigos que violem o contrato. Teste PostgreSQL reproduz a tentativa em commits separados e exige rejeição.

### [REV-05] `OPENING` tardia podia ser registrada na versão 2 — Alta — corrigido

- **Onde:** `migrations/Migration202611280006.ts:19` e `migrations/Migration202611280005.ts:20`.
- **Evidência:** após confirmar wallet com saldo zero/versão 1, um segundo commit adicionou `OPENING`, crédito de 100 centavos e versão 2; o banco aceitou e retornou `OPENING | 2 | 2 | 100`.
- **Problema original:** o crédito inicial deixava de ser atômico com a criação da wallet, contrariando a regra de `OPENING`.
- **Correção e prova:** o mesmo trigger exige versão 1 para o ledger de `OPENING`. A regressão confirma a wallet zero no primeiro commit e verifica que o segundo commit, com `OPENING` na versão 2, é recusado pelo PostgreSQL.

### [REV-06] Worker podia expirar referência processada dentro do prazo — Média — corrigido

- **Onde:** `src/domain/settle-wager.ts:38` e `src/application/retry-pending-reference.ts:35`.
- **Evidência original:** para `PENDING_REFERENCE`, `settleWager` comparava `at >= expiresAt` antes de inspecionar o estado e `processedAt` da referência. Uma execução do domínio com referência processada às 23h, prazo às 24h e reavaliação às 25h retornou `REJECTED/REFERENCE_TIMEOUT`.
- **Problema original:** uma demora do worker mudava o resultado de uma referência válida. O teste existente cobria apenas a chegada tardia da referência, que deve continuar rejeitada.
- **Correção e prova:** `settleWager` usa `processedAt` para distinguir referência processada antes do prazo de referência tardia. Testes de domínio e HTTP cobrem o worker atrasado e preservam a rejeição quando a referência chegou após o prazo.

Após as correções, `bun run typecheck` e **137 testes** passaram no container com PostgreSQL e MiniStack. A suíte completa passou em quatro execuções consecutivas; o teste de 50 replays registra status e corpo de qualquer resposta inesperada para facilitar o diagnóstico caso a falha intermitente anterior reapareça. A carga documentada passou com **650 requisições medidas sem erro**. Não foram identificados outros bugs confirmados nesta revisão. A auditoria de segurança está em [SECURITY_REVIEW.md](SECURITY_REVIEW.md).
