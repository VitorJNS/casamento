// Robo de teste manual: abre o Chrome e usa o site como pessoas de verdade usariam
// (noivos, convidado, cerimonialista), clicando nos botoes e preenchendo os formularios.
// Roda no mesmo ambiente isolado da suite de integracao: banco temporario, InfinitePay e
// Resend simuladas. Nao toca producao, nao envia email e nao cobra nada.
//
//   npm run test:robo                 # mostra o navegador, em velocidade de leitura
//   npm run test:robo -- --rapido     # sem janela, o mais rapido possivel
//   npm run test:robo -- --celular    # tela de celular (390x844)
//
// No final gera um relatorio HTML com um print de cada passo em tests/robot/output/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright";

import { startTestEnvironment } from "../integration/support/environment.mjs";
import { TEST_ENV } from "../integration/support/harness.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
process.chdir(root);

const args = new Set(process.argv.slice(2));
const FAST = args.has("--rapido") || args.has("--headless");
const MOBILE = args.has("--celular");

const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
const outDir = path.join(root, "tests", "robot", "output", `${stamp}${MOBILE ? "-celular" : ""}`);
fs.mkdirSync(outDir, { recursive: true });

const journeys = [];
let current = null;
let shotCounter = 0;

function journey(title, fn) {
  journeys.push({ title, fn, steps: [], alerts: [], ok: true, skipped: false });
}

/**
 * Executa um passo e tira um print da pagina no final (ou no erro).
 * `page` pode ser uma funcao, para fotografar uma janela aberta durante o passo (ex.: checkout).
 */
async function step(title, pageOrGetter, fn) {
  const entry = { title, ok: true, error: null, shot: null };
  current.steps.push(entry);
  const started = Date.now();
  try {
    await fn();
  } catch (error) {
    entry.ok = false;
    entry.error = String(error?.message ?? error).split("\n").slice(0, 6).join("\n");
  }
  try {
    const file = `${String(++shotCounter).padStart(2, "0")}-${slugify(title)}.png`;
    const page = typeof pageOrGetter === "function" ? pageOrGetter() : pageOrGetter;
    await page.screenshot({ path: path.join(outDir, file), fullPage: false });
    entry.shot = file;
  } catch {
    // pagina fechada: sem print
  }
  const ms = Date.now() - started;
  console.log(`    ${entry.ok ? "✔" : "✘"} ${title} (${ms}ms)`);
  if (!entry.ok) {
    console.log(`      ${entry.error.split("\n").join("\n      ")}`);
    throw Object.assign(new Error(entry.error), { reported: true });
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function slugify(text) {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

/** Coleta erros de JavaScript e respostas 5xx do app para aparecerem como alertas no relatorio. */
function watch(page, baseUrl) {
  page.on("pageerror", (error) => current?.alerts.push(`Erro de JavaScript em ${page.url()}: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 500 && response.url().startsWith(baseUrl)) {
      current?.alerts.push(`HTTP ${response.status()} em ${response.request().method()} ${response.url().replace(baseUrl, "")}`);
    }
  });
  page.on("popup", (popup) => watch(popup, baseUrl));
  return page;
}

// ---------------------------------------------------------------------------------------

let environment = null;
let browser = null;
process.on("SIGINT", async () => {
  await browser?.close().catch(() => {});
  await environment?.stop();
  process.exit(130);
});

let exitCode = 1;

try {
  console.log("Subindo ambiente isolado (banco temporario + InfinitePay/Resend simuladas + site)...");
  environment = await startTestEnvironment({ logPrefix: "casamento-robo" });
  const { baseUrl, prisma, mock } = environment;
  console.log(`Site de teste em ${baseUrl}`);

  browser = await chromium.launch({
    channel: "chrome",
    headless: FAST,
    slowMo: FAST ? 0 : 250,
    args: ["--mute-audio"],
  });

  const contextOptions = MOBILE
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "pt-BR" }
    : { viewport: { width: 1366, height: 860 }, locale: "pt-BR" };

  const newPage = async () => {
    const context = await browser.newContext(contextOptions);
    context.setDefaultTimeout(30_000);
    return watch(await context.newPage(), baseUrl);
  };

  const admin = await newPage();
  const guest = await newPage();
  const cerimonial = await newPage();

  const run = `${Date.now()}`.slice(-5);
  const family = `Familia Robo ${run}`;
  const ana = `Ana Robo ${run}`;
  const bruno = `Bruno Robo ${run}`;
  const davi = `Davi Robo ${run}`;
  const carla = `Carla Robo ${run}`;
  const rsvpNote = `Recado do robo ${run}`;
  const buyers = { pix: `Pix Robo ${run}`, card: `Cartao Robo ${run}`, cancel: `Desistente Robo ${run}` };

  // ---- Noivos ----------------------------------------------------------------------------
  journey("Noivos entram e cadastram convidados", async () => {
    await step("Area logada bloqueia quem nao entrou", guest, async () => {
      await guest.goto(`${baseUrl}/admin/convidados`);
      await guest.waitForURL((url) => url.pathname === "/admin");
      await guest.getByPlaceholder("Digite sua senha").waitFor();
    });

    await step("Senha errada mostra erro e nao entra", admin, async () => {
      await admin.goto(`${baseUrl}/admin`);
      await admin.getByPlaceholder("Digite sua senha").fill("senha-errada");
      await admin.getByRole("button", { name: "Acessar painel dos noivos" }).click();
      await admin.getByText("Senha invalida.").waitFor();
      check(new URL(admin.url()).pathname === "/admin", "deveria continuar na tela de login");
    });

    await step("Senha certa abre a lista de convidados", admin, async () => {
      await admin.getByPlaceholder("Digite sua senha").fill(TEST_ENV.ADMIN_PASSWORD);
      await admin.getByRole("button", { name: "Acessar painel dos noivos" }).click();
      await admin.waitForURL((url) => url.pathname === "/admin/convidados");
    });

    const toCreate = [
      { name: ana, familyLabel: family, whatsapp: "(11) 99999-0001" },
      { name: bruno, familyLabel: family, whatsapp: "(11) 99999-0002" },
      { name: davi, familyLabel: family, whatsapp: "(11) 99999-0003", isChild: true },
      { name: carla, familyLabel: "", whatsapp: "(11) 99999-0004" },
    ];
    for (const item of toCreate) {
      await step(`Cadastra ${item.name}${item.familyLabel ? ` (${item.familyLabel})` : ""}`, admin, async () => {
        await admin.getByRole("button", { name: "Adicionar convidado" }).first().click();
        const dialog = admin.locator("form").filter({ has: admin.getByRole("button", { name: "Salvar convidado" }) });
        await dialog.getByPlaceholder("Nome do convidado").fill(item.name);
        if (item.whatsapp) await dialog.getByPlaceholder("WhatsApp individual do convidado").fill(item.whatsapp);
        if (item.familyLabel) await dialog.getByPlaceholder("Ex.: Familia Silva").fill(item.familyLabel);
        if (item.isChild) await dialog.getByLabel("Marcar como crianca").check();
        await dialog.getByRole("button", { name: "Salvar convidado" }).click();
        // Espera o modal fechar ou uma mensagem de erro aparecer (o que vier primeiro).
        await admin.waitForFunction(
          () => ![...document.querySelectorAll("h2")].some((h) => h.textContent?.includes("Adicionar convidado")) ||
            Boolean(document.querySelector("form .text-rose-700")),
        );
        const formError = dialog.locator(".text-rose-700");
        if (await formError.isVisible()) throw new Error(`formulario recusou: ${await formError.innerText()}`);
      });
    }

    await step("Busca mostra os 4 convidados cadastrados", admin, async () => {
      await admin.getByPlaceholder("Digite pelo menos 3 letras do nome").fill(`Robo ${run}`);
      for (const name of [ana, bruno, davi, carla]) {
        await admin.getByText(name, { exact: true }).first().waitFor();
      }
      const saved = await prisma.$queryRawUnsafe(
        "SELECT COUNT(*)::int AS total FROM guest_list_entries WHERE guest_name LIKE $1",
        `%Robo ${run}`,
      );
      check(saved[0].total === 4, `esperava 4 convidados no banco, achei ${saved[0].total}`);
    });
  });

  // ---- Convidado: RSVP ---------------------------------------------------------------------
  journey("Convidado confirma presenca da familia", async () => {
    const nameInput = () => guest.getByPlaceholder("Digite pelo menos 3 letras do seu nome");

    await step("Busca pelo nome encontra o grupo da familia", guest, async () => {
      await guest.goto(`${baseUrl}/#rsvp`);
      await nameInput().scrollIntoViewIfNeeded();
      await nameInput().fill(ana);
      await guest.getByPlaceholder("Digite o email para receber o comprovante").fill(`ana-${run}@example.com`);
      await guest.getByRole("button", { name: "Buscar meus nomes" }).click();
      await guest.getByText("Confirmacao por grupo").waitFor();
      for (const name of [ana, bruno, davi]) await guest.getByText(name, { exact: true }).waitFor();
      check(!(await guest.getByText(carla, { exact: true }).isVisible()), "Carla e de outro convite e nao deveria aparecer");
    });

    await step("Marca Ana e Davi como 'Irei', Bruno como 'Nao irei' e envia", guest, async () => {
      const row = (name) => guest.locator("div.rounded-2xl").filter({ hasText: name });
      await row(bruno).getByRole("button", { name: "Nao irei", exact: true }).click();
      await row(ana).getByRole("button", { name: "Irei", exact: true }).click();
      await guest.getByPlaceholder("Se quiser, deixe um recado carinhoso para nós.").fill(rsvpNote);
      await guest.getByRole("button", { name: "Salvar resposta" }).click();
      await guest.getByText("Resposta registrada com sucesso").waitFor();
      check(mock.emailsTo(`ana-${run}@example.com`).length === 1, "convidado deveria receber 1 email de confirmacao");
    });

    await step("Buscar de novo mostra que ja respondeu (sem duplicar)", guest, async () => {
      await guest.reload();
      await nameInput().scrollIntoViewIfNeeded();
      await nameInput().fill(bruno);
      await guest.getByPlaceholder("Digite o email para receber o comprovante").fill(`ana-${run}@example.com`);
      await guest.getByRole("button", { name: "Buscar meus nomes" }).click();
      await guest.getByText("Ja respondeu: Nao irei").waitFor();
      await guest.getByText("Ja respondeu: Irei").first().waitFor();
      const locked = guest.locator("div.rounded-2xl").filter({ hasText: bruno }).getByRole("button", { name: "Irei", exact: true });
      check(await locked.isDisabled(), "botoes de quem ja respondeu deveriam estar bloqueados");
    });
  });

  // ---- Convidado: presentes -------------------------------------------------------------
  async function openCartAndFill(page, buyer, email) {
    // Desktop: botao "Ver carrinho"; celular: icone com aria-label "Ver carrinho" ou a barra fixa.
    await page
      .locator("#presentes")
      .getByRole("button", { name: /Ver carrinho|itens no carrinho/ })
      .filter({ visible: true })
      .first()
      .click();
    await page.getByPlaceholder("Digite seu nome completo").fill(buyer);
    await page.getByPlaceholder("seu@email.com.br").fill(email);
    await page.getByPlaceholder(/Deixe um recado/).fill(`Felicidades! (${buyer})`);
  }

  /** Clicar em "Adicionar" ja abre o carrinho; "Adicionar mais itens" volta para a lista. */
  async function addGifts(page, count) {
    await page.goto(`${baseUrl}/#presentes`);
    for (let i = 0; i < count; i += 1) {
      const add = page.locator("#presentes").getByRole("button", { name: "Adicionar", exact: true }).first();
      await add.scrollIntoViewIfNeeded();
      await add.click();
      await page.getByRole("button", { name: "Adicionar mais itens" }).click();
    }
  }

  async function goToCheckout(page) {
    const [popup] = await Promise.all([
      page.context().waitForEvent("page"),
      page.getByRole("button", { name: "Finalizar compra" }).click(),
    ]);
    await popup.getByRole("button", { name: "Pagar com Pix" }).waitFor();
    return popup;
  }

  /** Itens do carrinho salvo no navegador do comprador (espera ate bater com o esperado). */
  async function expectCart(page, expectedCount, message) {
    const deadline = Date.now() + 10_000;
    let items = [];
    for (;;) {
      items = await page.evaluate(() => JSON.parse(window.localStorage.getItem("casamento-cart-v1") || "[]"));
      const count = items.reduce((sum, item) => sum + item.quantity, 0);
      if (count === expectedCount) return items;
      if (Date.now() > deadline) throw new Error(`${message}: esperava ${expectedCount} item(ns) no carrinho, achei ${count} (${JSON.stringify(items)})`);
      await page.waitForTimeout(250);
    }
  }

  /** O contador de itens na tela da lista de presentes. */
  async function expectCartBadge(page, expectedCount) {
    if (MOBILE) {
      const bar = page.locator("[data-mobile-cart-bar]");
      if (expectedCount === 0) await bar.waitFor({ state: "detached" });
      else await bar.filter({ hasText: `${expectedCount} itens no carrinho` }).waitFor();
    } else {
      const label = expectedCount === 0 ? "Nenhum item" : `${expectedCount} ${expectedCount === 1 ? "item" : "itens"}`;
      await page.locator("#presentes").getByRole("button", { name: /Ver carrinho/ }).filter({ hasText: label }).filter({ visible: true }).waitFor();
    }
  }

  const latestOrder = (buyer) =>
    prisma.order.findFirst({ where: { guestName: buyer }, orderBy: { createdAt: "desc" }, include: { paymentEvents: true, items: true } });

  journey("Convidado compra presentes e paga com Pix", async () => {
    const buyer = await newPage();
    let popup = null;
    await step("Adiciona 2 presentes e aumenta a quantidade de um", buyer, async () => {
      await addGifts(buyer, 2);
      await buyer.locator("#presentes").getByRole("button", { name: "Aumentar quantidade" }).first().click();
    });

    await step("Abre o carrinho e preenche os dados", buyer, async () => {
      await openCartAndFill(buyer, buyers.pix, `pix-${run}@example.com`);
      await buyer.getByRole("button", { name: "Finalizar compra" }).waitFor();
    });

    await step("Finalizar compra abre o checkout da InfinitePay (simulado)", () => popup ?? buyer, async () => {
      popup = await goToCheckout(buyer);
      const order = await latestOrder(buyers.pix);
      check(order?.status === "checkout_created", `pedido deveria estar checkout_created, esta ${order?.status}`);
      check(order.items.length === 2 && order.items.some((item) => item.quantity === 2), "pedido deveria ter 2 presentes, um com quantidade 2");
    });

    await step("Com o checkout aberto, coloca mais um presente no carrinho", buyer, async () => {
      await buyer.bringToFront();
      const add = buyer.locator("#presentes").getByRole("button", { name: "Adicionar", exact: true }).first();
      await add.scrollIntoViewIfNeeded();
      await add.click();
      await buyer.getByRole("button", { name: "Adicionar mais itens" }).click();
      await expectCart(buyer, 4, "carrinho com os 3 do pedido + 1 novo");
      await popup.bringToFront();
    });

    await step("Paga com Pix e volta para a tela de sucesso com status Pago", () => popup ?? buyer, async () => {
      await popup.getByRole("button", { name: "Pagar com Pix" }).click();
      await popup.waitForURL((url) => url.pathname === "/pagamento/sucesso");
      await popup.getByRole("heading", { name: "Pago", exact: true }).waitFor();
      const order = await latestOrder(buyers.pix);
      check(order.status === "paid", `pedido deveria estar pago, esta ${order.status}`);
      check(order.paymentEvents.length === 1, `esperava 1 evento de pagamento, achei ${order.paymentEvents.length}`);
      const delivery = mock.webhookDeliveries.at(-1);
      check(delivery?.status === 200, `webhook deveria responder 200, respondeu ${delivery?.status}: ${delivery?.body}`);
      check(mock.emailsTo(`pix-${run}@example.com`).length === 1, "comprador deveria receber 1 email");
    });

    await step("Carrinho fica so com o presente que nao foi pago", buyer, async () => {
      await buyer.bringToFront();
      await expectCart(buyer, 1, "depois do pagamento");
      await expectCartBadge(buyer, 1);
      await popup.bringToFront();
    });

    await step("Recarregar a tela de sucesso nao duplica nada", () => popup ?? buyer, async () => {
      await popup.reload();
      await popup.getByRole("heading", { name: "Pago", exact: true }).waitFor();
      const order = await latestOrder(buyers.pix);
      check(order.paymentEvents.length === 1, "recarregar nao deveria criar outro evento de pagamento");
      check(mock.emailsTo(`pix-${run}@example.com`).length === 1, "recarregar nao deveria reenviar email");
    });
    await popup?.close();
  });

  journey("Cartao com webhook perdido: o site confirma sozinho", async () => {
    const buyer = await newPage();
    let popup = null;
    await step("Compra 1 presente e vai ao checkout", () => popup ?? buyer, async () => {
      await addGifts(buyer, 1);
      await openCartAndFill(buyer, buyers.card, `cartao-${run}@example.com`);
      popup = await goToCheckout(buyer);
    });

    await step("Paga no cartao sem o webhook chegar e a tela de sucesso confirma", () => popup ?? buyer, async () => {
      mock.setDropWebhooks(true);
      try {
        await popup.getByRole("button", { name: "Pagar com cartão" }).click();
        await popup.waitForURL((url) => url.pathname === "/pagamento/sucesso");
        await popup.getByRole("heading", { name: "Pago", exact: true }).waitFor();
      } finally {
        mock.setDropWebhooks(false);
      }
      const order = await latestOrder(buyers.card);
      check(order.status === "paid", `pedido deveria estar pago, esta ${order.status}`);
      check(order.paymentEvents.length === 1, `esperava 1 evento de pagamento, achei ${order.paymentEvents.length}`);
    });

    await step("Carrinho esvazia depois do pagamento", buyer, async () => {
      await buyer.bringToFront();
      await expectCart(buyer, 0, "depois do pagamento");
      await expectCartBadge(buyer, 0);
    });
    await popup?.close();
  });

  journey("Convidado desiste no checkout", async () => {
    const buyer = await newPage();
    let popup = null;
    await step("Compra 1 presente e vai ao checkout", () => popup ?? buyer, async () => {
      await addGifts(buyer, 1);
      await openCartAndFill(buyer, buyers.cancel, `desiste-${run}@example.com`);
      popup = await goToCheckout(buyer);
    });

    await step("Cancela e o pedido nao vira pago", () => popup ?? buyer, async () => {
      await popup.getByRole("link", { name: "Cancelar e voltar ao site" }).click();
      await popup.waitForURL((url) => url.pathname === "/pagamento/cancelado");
      await popup.getByText("Pagamento nao concluido").waitFor();
      const order = await latestOrder(buyers.cancel);
      check(order.status !== "paid", "pedido cancelado nao pode estar pago");
      check(mock.emailsTo(`desiste-${run}@example.com`).length === 0, "nao deveria mandar email de presente pago");
    });

    await step("Carrinho continua com o presente para tentar de novo", buyer, async () => {
      await popup.close();
      await buyer.bringToFront();
      await expectCart(buyer, 1, "depois de desistir");
      await expectCartBadge(buyer, 1);
    });
    await popup?.close();
  });

  // ---- Noivos conferem ----------------------------------------------------------------------
  journey("Noivos conferem presentes e recados", async () => {
    await step("Presentes pagos aparecem no painel (e o cancelado nao)", admin, async () => {
      await admin.goto(`${baseUrl}/admin/presentes`);
      await admin.getByText(buyers.pix).first().waitFor();
      await admin.getByText(buyers.card).first().waitFor();
      check(!(await admin.getByText(buyers.cancel).first().isVisible()), "pedido cancelado nao deveria aparecer como pago");
    });

    await step("Recado do RSVP aparece para os noivos", admin, async () => {
      await admin.goto(`${baseUrl}/admin/convidados`);
      await admin.getByPlaceholder("Digite pelo menos 3 letras do nome").fill(ana);
      await admin.getByText(ana, { exact: true }).first().waitFor();
      const html = await admin.content();
      check(html.includes(rsvpNote), "recado do convidado nao apareceu na pagina dos noivos");
    });
  });

  // ---- Cerimonialista ---------------------------------------------------------------------
  journey("Cerimonialista acompanha as presencas", async () => {
    await step("Entra no painel da cerimonialista", cerimonial, async () => {
      await cerimonial.goto(`${baseUrl}/cerimonial`);
      await cerimonial.getByPlaceholder("Digite sua senha").fill(TEST_ENV.CERIMONIAL_PASSWORD);
      await cerimonial.getByRole("button", { name: "Acessar painel" }).click();
      await cerimonial.waitForURL((url) => url.pathname === "/cerimonial/dashboard");
    });

    await step("Status de cada convidado esta certo", cerimonial, async () => {
      await cerimonial.getByPlaceholder("Buscar convidado ou familia...").fill(`Robo ${run}`);
      const expected = { [ana]: "Confirmado", [davi]: "Confirmado", [bruno]: "Recusado", [carla]: "Pendente" };
      for (const [name, label] of Object.entries(expected)) {
        const row = cerimonial
          .locator("tr:visible, article:visible")
          .filter({ has: cerimonial.getByText(name, { exact: true }) });
        await row.first().scrollIntoViewIfNeeded();
        const text = await row.first().innerText();
        check(text.includes(label), `${name}: esperava "${label}", a linha mostra "${text.replace(/\s+/g, " ").trim()}"`);
      }
    });

    await step("Sair encerra a sessao", cerimonial, async () => {
      await cerimonial.getByRole("button", { name: "Sair" }).first().click();
      await cerimonial.waitForURL((url) => url.pathname === "/cerimonial");
      await cerimonial.goto(`${baseUrl}/cerimonial/dashboard`);
      await cerimonial.waitForURL((url) => url.pathname === "/cerimonial");
      await cerimonial.getByPlaceholder("Digite sua senha").waitFor();
    });
  });

  journey("Noivos saem da area logada", async () => {
    await step("Sair encerra a sessao dos noivos", admin, async () => {
      await admin.getByRole("button", { name: "Sair" }).first().click();
      await admin.waitForURL((url) => url.pathname === "/admin");
      await admin.goto(`${baseUrl}/admin/convidados`);
      await admin.waitForURL((url) => url.pathname === "/admin");
      await admin.getByPlaceholder("Digite sua senha").waitFor();
    });
  });

  // ---- Execucao -------------------------------------------------------------------------
  // As jornadas usam dados das anteriores: depois de uma falha seguimos tentando as demais,
  // mas a primeira falha costuma ser a causa das seguintes.
  for (const item of journeys) {
    current = item;
    console.log(`\n▶ ${item.title}`);
    try {
      await item.fn();
    } catch (error) {
      item.ok = false;
      if (!error?.reported) {
        item.steps.push({ title: "Erro inesperado", ok: false, error: String(error?.message ?? error), shot: null });
        console.log(`    ✘ ${error?.message ?? error}`);
      }
    }
    for (const alert of item.alerts) console.log(`    ⚠ ${alert}`);
  }

  writeReport({ baseUrl });
  const failed = journeys.filter((item) => !item.ok);
  const alerts = journeys.reduce((sum, item) => sum + item.alerts.length, 0);
  console.log(
    `\n${journeys.length - failed.length} de ${journeys.length} jornadas ok` +
      (alerts ? `, ${alerts} alerta(s) (erros de JS ou HTTP 5xx)` : "") +
      `.\nRelatorio com prints: ${path.join(outDir, "relatorio.html")}`,
  );
  if (failed.length) console.log(`Log do servidor: ${environment.logFile}`);
  exitCode = failed.length === 0 ? 0 : 1;
} catch (error) {
  console.error("\nErro na infraestrutura do robo:", error?.stack ?? error);
  const logFile = error?.logFile ?? environment?.logFile;
  if (logFile) console.error(`Log do servidor: ${logFile}`);
} finally {
  await browser?.close().catch(() => {});
  await environment?.stop();
}

process.exit(exitCode);

function writeReport({ baseUrl }) {
  const esc = (value) => String(value).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
  const sections = journeys
    .map((item) => {
      const steps = item.steps
        .map(
          (s) => `<div class="step ${s.ok ? "ok" : "fail"}">
  <p class="title">${s.ok ? "✔" : "✘"} ${esc(s.title)}</p>
  ${s.error ? `<pre>${esc(s.error)}</pre>` : ""}
  ${s.shot ? `<a href="${esc(s.shot)}" target="_blank"><img src="${esc(s.shot)}" loading="lazy" alt=""></a>` : ""}
</div>`,
        )
        .join("\n");
      const alerts = item.alerts.length
        ? `<ul class="alerts">${item.alerts.map((a) => `<li>⚠ ${esc(a)}</li>`).join("")}</ul>`
        : "";
      return `<section><h2 class="${item.ok ? "ok" : "fail"}">${item.ok ? "✔" : "✘"} ${esc(item.title)}</h2>${alerts}<div class="grid">${steps}</div></section>`;
    })
    .join("\n");
  const okCount = journeys.filter((item) => item.ok).length;
  const html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Robo de teste - ${esc(stamp)}</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;background:#fafaf9;color:#18181b}
h1{margin:0 0 4px} .meta{color:#71717a;margin:0 0 24px}
section{margin-bottom:32px} h2{font-size:18px} h2.ok{color:#15803d} h2.fail{color:#b91c1c}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:16px}
.step{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:12px} .step.fail{border-color:#fca5a5;background:#fef2f2}
.step .title{margin:0 0 8px;font-weight:600;font-size:14px} .step img{width:100%;border-radius:8px;border:1px solid #e4e4e7}
pre{white-space:pre-wrap;font-size:12px;color:#b91c1c;margin:0 0 8px} .alerts{color:#a16207;font-size:13px}
</style></head><body>
<h1>Robo de teste: ${okCount} de ${journeys.length} jornadas ok</h1>
<p class="meta">${esc(new Date().toLocaleString("pt-BR"))} · ${MOBILE ? "celular 390x844" : "desktop 1366x860"} · ambiente isolado ${esc(baseUrl)} (banco temporario, pagamentos simulados)</p>
${sections}
</body></html>`;
  fs.writeFileSync(path.join(outDir, "relatorio.html"), html);
}
