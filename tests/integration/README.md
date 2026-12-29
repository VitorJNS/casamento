# Suite de integracao

Testa os fluxos criticos (pagamentos, confirmacao de presenca, area logada) contra o app
real, sem tocar producao:

- sobe um **Postgres temporario** (`embedded-postgres`, apagado ao final);
- sobe um **mock da InfinitePay e da Resend** (nenhum email e enviado de verdade);
- sobe um `next dev` proprio numa porta livre, com pasta de build separada
  (`.next/integration`), entao pode rodar com um `npm run dev` aberto;
- **nao le o banco nem as chaves do `.env.local`**: todas as variaveis sensiveis sao
  sobrescritas com valores de teste (`support/harness.mjs` → `TEST_ENV`).

```bash
npm run test:integration            # todas as suites
npm run test:integration -- rsvp    # so as suites cujo nome contem "rsvp"
```

Leva cerca de 1–2 minutos (a maior parte e o `next dev` compilando as rotas). Em caso de
falha, o caminho do log do servidor e impresso no final.

## Estrutura

| Arquivo | O que cobre |
| --- | --- |
| `payments.test.mjs` | checkout, webhook (token, confirmacao via `payment_check`, valor, deduplicacao, atomicidade), reconciliacao (`check-status`) |
| `rsvp.test.mjs` | busca de convite, familias, respostas parciais/repetidas, concorrencia, validacao, paineis |
| `auth.test.mjs` | 401 em todas as rotas protegidas, paginas sem vazamento, isolamento entre papeis, cookies forjados/expirados, logout, limite de tentativas |
| `misc.test.mjs` | paginas publicas, erros sem detalhes internos, convidados, fornecedores, contratos, reset (roda por ultimo) |
| `support/mock-server.mjs` | mock da InfinitePay (`/links`, `/payment_check`) e da Resend (`/emails`) |
| `support/harness.mjs` | runner minimo e helpers (`api`, `login`, `webhook`, `createOrder`, `approvePayment`, `createGuest`) |
| `run.mjs` | sobe/derruba a infraestrutura e executa as suites |

O mock do `payment_check` imita a API real: so confirma quando `order_nsu` +
`transaction_nsu` + `slug` batem com um pagamento registrado por `approvePayment`;
qualquer outra combinacao devolve `{ "success": false }`.

Para criar um cenario novo, adicione um `test(...)` na suite da area (ou crie
`<nome>.test.mjs` e inclua o nome em `SUITES`, em `run.mjs`).
