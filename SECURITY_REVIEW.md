# Revisão de segurança

**Veredito: NO-GO para exposição pública ou dados reais.** O desafio aceita a ausência de IdP nesta entrega de dois dias; esta configuração serve apenas para demonstração local. O Compose vincula as portas a `127.0.0.1`, mas isso não substitui autenticação e autorização.

## Achados confirmados

### [SEC-12] Guard permissivo nas rotas de domínio — Crítica

- **Onde:** `src/infrastructure/http/provider-identity.guard.ts:6`, `src/infrastructure/http/wallet.controller.ts:22`, `src/infrastructure/http/wager.controller.ts:23`.
- **Evidência:** `canActivate()` retorna `true` sem verificar credenciais ou vincular `playerId`/`providerId` a uma identidade.
- **Exploração:** se a API for alcançável, qualquer cliente pode abrir uma wallet com `initialBalance` e enviar `WIN` com crédito arbitrário, além de submeter operações como outro provedor. O saldo segue coerente com o ledger, mas a origem do comando não é confiável.
- **Correção:** integrar um IdP OIDC e fazer o guard validar assinatura, issuer, audience, expiração e claims; exigir vínculo do principal com o player e o provider em todas as rotas de domínio.
- **Prova:** inspeção do guard e de `src/infrastructure/http/wallet.controller.ts:119`/`src/infrastructure/http/wager.controller.ts:98`. A demonstração foi mantida permissiva conforme `desafio.md` §2; o risco fica explícito no README e na arquitetura.

### [SEC-13] Leitura de wallet e transação por ID sem autorização — Crítica (CWE-639)

- **Onde:** `src/infrastructure/http/wallet.controller.ts:33`, `src/infrastructure/http/wager.controller.ts:32`, `src/infrastructure/http/wager.controller.ts:156`.
- **Evidência:** as rotas aceitam IDs fornecidos pelo cliente; o guard acima não autentica o titular nem o provider. IDs válidos conhecidos podem ser consultados por terceiros.
- **Exploração:** um cliente com ID obtido de logs, evento ou outra fonte lê saldo, ledger e resultado de outra pessoa.
- **Correção:** filtrar cada consulta pelo player/provider autenticado e responder `403` ou `404` quando o recurso não pertencer ao principal.
- **Prova:** inspeção dos controllers e dos casos de uso de leitura. Não há duas identidades de teste porque o perfil atual não implementa contas.

### [SEC-26] Transporte e cabeçalhos de produção ausentes — Média

- **Onde:** `src/main.ts:7`, `compose.yaml:63`.
- **Evidência:** a aplicação escuta HTTP local, sem terminação TLS ou cabeçalhos como HSTS e `X-Content-Type-Options` configurados no repositório.
- **Exploração:** em implantação pública sem proxy seguro, tráfego e respostas ficam sem proteção adequada.
- **Correção:** exigir TLS em proxy confiável, acrescentar cabeçalhos de segurança e manter a API em rede privada até a integração de identidade.
- **Prova:** inspeção do bootstrap e do Compose. A porta do Compose está limitada a `127.0.0.1` no perfil entregue.

### [SEC-32] Sem limite de requisições por identidade — Média

- **Onde:** `src/infrastructure/http/wallet.controller.ts:89`, `src/infrastructure/http/wager.controller.ts:53`.
- **Evidência:** não há throttling ou quota nas rotas que criam wallet e comandos financeiros. O limite de corpo evita payload grande, mas não volume de requisições pequenas.
- **Exploração:** se exposta, a API pode sofrer abuso de processamento e crescimento de banco/fila.
- **Correção:** após autenticação, aplicar quota por provider e limites de entrada no gateway, com métricas de rejeição.
- **Prova:** inspeção dos controllers e do bootstrap; não foi feito teste de carga destrutivo.

## Matriz Go/No-Go do checklist

Legenda: ✅ verificado; ❌ proteção ausente; ⚠️ não verificado por completo; N/A não se aplica.

| Item | Estado | Evidência ou motivo |
|---|---|---|
| SEC-01 segredos | ✅ | Busca no código e histórico encontrou apenas credenciais locais de exemplo (`test`/`jungle`). |
| SEC-02 arquivos sensíveis | ✅ | `.gitignore` cobre `.env`, `*.pem` e `*.key`; só `.env.example` está versionado. |
| SEC-03 segredo no navegador | N/A | Não há frontend. |
| SEC-04 superfície | ❌ | Rotas financeiras e `/metrics` não têm autorização; ver SEC-12. |
| SEC-05 dependências | ⚠️ | Não há auditoria de dependências repetível configurada como gate no projeto. |
| SEC-06 limite de entrada | ✅ | Corpo JSON bruto limitado a 64 KiB em `src/main.ts`; requisição local de 66 KiB recebeu `413`. Campos e envelope SQS têm validação no servidor. |
| SEC-07 upload | N/A | Não há upload. |
| SEC-08 mídia externa | N/A | Não há mídia. |
| SEC-09 injeção/XSS | ✅ | SQL usa parâmetros; não há HTML ou comando shell construído a partir da API. |
| SEC-10 erros | ✅ | Controllers mapeiam payload, conflito, regra e indisponibilidade; erro inesperado não é devolvido com SQL/stack. |
| SEC-11 enumeração de login | N/A | Não há login. |
| SEC-12 autenticação | ❌ | Guard permissivo; ver achado. |
| SEC-13 IDOR | ❌ | Consultas por ID sem principal; ver achado. |
| SEC-14 RLS/BaaS | N/A | PostgreSQL é acessado apenas pelo servidor; não há cliente BaaS. |
| SEC-15 atomicidade | ✅ | Lock da wallet, constraints/triggers e testes com 50 replays e três processos. |
| SEC-16 integrações | ✅ | Inbox única e hash protegem redelivery SQS; fila é canal interno confiável definido pelo desafio. |
| SEC-17 confiança no cliente | ❌ | Valores e identidades são validados estruturalmente, mas a origem de crédito não é autenticada; ver SEC-12. |
| SEC-18 afiliados | N/A | Não há afiliados. |
| SEC-19 casos limite | ✅ | Testes cobrem zero, negativos, overflow, saldo insuficiente e referências inválidas. |
| SEC-20 segurança por padrão | ❌ | Atomicidade, validação em camadas, usuário não-root e ambientes de teste isolados; falta identidade, menor privilégio de produção e TLS. |
| SEC-21 separação | ✅ | Domínio, aplicação e infraestrutura separados; SQL transacional reside nos casos de uso. |
| SEC-22 integração | ✅ | Suíte em PostgreSQL/MiniStack descartáveis: 120 testes, incluindo três processos e morte antes do ack. |
| SEC-23 CORS | ✅ | CORS com credenciais não é habilitado. |
| SEC-24 sessão/CSRF | N/A | Não há cookies ou sessão. |
| SEC-25 JWT | N/A | Não há JWT. |
| SEC-26 HTTPS/cabeçalhos | ❌ | Sem configuração de produção; ver achado. |
| SEC-27 debug | ✅ | Sem Swagger/debug público ou log do corpo financeiro. |
| SEC-28 mass assignment | ✅ | DTOs permitem apenas campos conhecidos; campos adicionais são recusados. |
| SEC-29 SSRF/redirect | N/A | API não busca URL indicada pelo usuário nem redireciona. |
| SEC-30 path traversal | N/A | API não recebe caminhos de arquivo. |
| SEC-31 logs sensíveis | ✅ | Logs estruturados usam IDs e estado, sem valor, saldo ou corpo. |
| SEC-32 abuso de custo | ❌ | Sem rate limit; ver achado. |
| SEC-33 recuperação de senha | N/A | Não há senha. |
| SEC-34 containers | ✅ | `USER bun`, sem segredo na imagem, portas do Compose em loopback e `JSON.parse` sem execução dinâmica. |

## Escopo e testes

A revisão cobriu o repositório e o histórico Git disponível. Testes dinâmicos foram executados apenas em PostgreSQL/MiniStack locais, com bancos e filas de teste descartáveis. A suíte comprova concorrência, idempotência, redelivery, rejeição de entradas e reconciliação; não houve pentest de infraestrutura externa, teste de carga ou auditoria de um proxy de produção. Credenciais `jungle`/`test` no Compose são apenas do perfil local e não devem ser reutilizadas em outro ambiente.
