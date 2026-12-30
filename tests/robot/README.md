# Robô de teste manual

Abre o Chrome e usa o site como as pessoas usariam, clicando nos botões e preenchendo formulários. Tira um print de cada passo e gera um relatório HTML no final.

```bash
npm run test:robo                 # mostra o navegador, devagar o bastante para acompanhar
npm run test:robo -- --rapido     # sem janela, o mais rápido possível
npm run test:robo -- --celular    # tela de celular (390x844)
```

O relatório fica em `tests/robot/output/<data>/relatorio.html`. Essa pasta é ignorada pelo git.

## É seguro?

Sim. O robô roda no mesmo ambiente isolado de `npm run test:integration`:

- **Banco:** Postgres temporário, apagado no final. O banco do `.env.local` (produção) não é usado.
- **InfinitePay:** simulada. Em vez do checkout real, abre uma página de teste com os botões "Pagar com Pix", "Pagar com cartão" e "Cancelar". Ao "pagar", ela dispara o webhook para o site, como a InfinitePay de verdade faz, e volta para `/pagamento/sucesso`.
- **Resend:** simulada. Nenhum email sai de verdade.
- **Site:** um `next dev` próprio, numa porta livre. Pode rodar com o seu `npm run dev` aberto.

Não rode ao mesmo tempo que `npm run test:integration`: os dois usam a mesma pasta de build (`.next/integration`).

Precisa do Google Chrome instalado, como os outros testes com Playwright do projeto.

## O que ele faz

| Jornada | Passos |
|---|---|
| Noivos cadastram convidados | A área logada bloqueia quem não entrou; senha errada mostra erro; entra; cadastra uma família de 3 pessoas (uma criança) e uma convidada avulsa |
| Convidado confirma presença | Busca pelo nome; vê só o grupo da família; marca quem vai e quem não vai; envia; ao buscar de novo, aparece "Já respondeu" e os botões ficam bloqueados |
| Compra com Pix | Adiciona 2 presentes e aumenta a quantidade de um; preenche o carrinho; o checkout abre em outra aba; com o checkout aberto, põe mais um presente no carrinho; paga; a tela de sucesso mostra "Pago"; só o presente novo continua no carrinho; recarregar a página não duplica o pagamento nem o email |
| Cartão com webhook perdido | Paga no cartão sem o webhook chegar; a tela de sucesso confirma o pagamento sozinha, consultando a InfinitePay; o carrinho esvazia |
| Desistência | Cancela no checkout; o pedido não vira pago, nenhum email é enviado e o carrinho continua cheio para tentar de novo |
| Noivos conferem | Os presentes pagos aparecem no painel e o cancelado não; o recado do RSVP aparece |
| Cerimonialista | Entra; o status de cada convidado está certo (confirmado, recusado, pendente); "Sair" encerra a sessão |
| Noivos saem | "Sair" encerra a sessão |

Além dos passos, o robô registra como **alerta** qualquer erro de JavaScript na página e qualquer resposta HTTP 5xx do site, mesmo que o passo tenha passado.

Cada execução cria convidados e compradores com um sufixo numérico próprio (ex.: `Ana Robo 51707`), mas o banco é sempre novo.

## Quando falha

O terminal mostra o passo, o erro e o caminho do log do servidor (`next dev`). O relatório traz o print do momento da falha. As jornadas usam dados das anteriores, então a primeira falha costuma ser a causa das seguintes.

Se todas as páginas falharem com `next/font/google queries have exactly one entry`, o cache do Turbopack guardou uma URL de fonte do Google que o Next 16.1 não entende. Apague `.next/integration` e rode de novo.
