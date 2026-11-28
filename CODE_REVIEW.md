# Revisão técnica do código

Escopo: domínio financeiro, persistência, API e mensageria da implementação do desafio. A revisão procurou falhas de lógica, bordas, concorrência, contratos e recuperação após falha. Os achados abaixo foram comunicados antes das correções e estão resolvidos no código entregue.

| ID e severidade | Evidência do problema | Correção e prova |
|---|---|---|
| REV-01 · Alta · confirmado | `src/domain/settle-wager.ts:38`: uma pendência podia liquidar depois do seu `expiresAt` quando a referência chegava tardiamente. Isso quebrava o estado terminal esperado para a expiração. | O prazo é verificado antes da referência; testes de domínio e HTTP provam rejeição permanente. |
| REV-02 · Média · confirmado | `src/infrastructure/http/health.controller.ts:8`: readiness usava nomes fixos e podia ignorar uma das filas configuradas. Uma instância podia informar `ready` sem a dependência real. | A verificação usa as três filas configuradas e consulta atributos SQS; teste HTTP cobre fila ausente. |
| REV-03 · Média · confirmado | `src/infrastructure/workers/outbox-publisher.ts:44`: dois publishers podiam reservar eventos posteriores da mesma wallet enquanto o primeiro ainda não estava publicado, invertendo a ordem no broker. | A migration `Migration202611280007` cria posição persistida; o claim exige que não haja evento anterior não publicado no agregado. Integração com MiniStack verifica a ordem sob claims concorrentes. |

Depois das correções, `bun run typecheck` e 120 testes passaram no container com PostgreSQL e MiniStack. As diferenças de organização e contrato ainda existentes estão em [.spec/distributed-wagering/drift.md](.spec/distributed-wagering/drift.md); riscos de segurança estão em [SECURITY_REVIEW.md](SECURITY_REVIEW.md).
