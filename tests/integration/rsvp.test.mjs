// Cenarios da confirmacao de presenca (RSVP) e de como ela aparece nos paineis.
import { uid } from "./support/harness.mjs";

export default function register(test, ctx) {
  const { api, prisma, mock, login, createGuest, assert } = ctx;
  let admin;
  const tag = uid(); // isola os nomes desta execucao

  const rsvp = (body) => api("/api/rsvp", { method: "POST", body });
  const lookupByName = (name) => api(`/api/rsvp?name=${encodeURIComponent(name)}`);
  const lookupById = (guestId) => api(`/api/rsvp?guestId=${encodeURIComponent(guestId)}`);
  const rowsFor = async (guestId) =>
    (await prisma.$queryRawUnsafe(
      `SELECT id, guest_count, child_count, attendance, guest_responses FROM rsvp_confirmations WHERE guest_responses @> $1::jsonb`,
      JSON.stringify([{ guestId }]),
    ));
  const family = async (label, members) => {
    const guests = [];
    for (const [name, isChild] of members) {
      guests.push(await createGuest(admin, { guestName: `${name} ${tag}`, familyLabel: label ? `${label} ${tag}` : "", isChild }));
    }
    return guests;
  };

  test("busca de convite funciona antes do primeiro RSVP (banco novo)", async () => {
    ({ cookie: admin } = await login("admin"));
    const [guest] = await family("", [["Primeiro Busca", false]]);
    const response = await lookupByName(`Primeiro Busca ${tag}`);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.guests[0].id, guest.id);
  });

  test("busca por nome devolve o grupo familiar inteiro, sem expor WhatsApp", async () => {
    const [ana, beto] = await family("Familia Busca", [["Ana Busca", false], ["Beto Busca", true]]);
    const response = await lookupByName(`ana busca ${tag}`);
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.guests.map((guest) => guest.id).sort(), [ana.id, beto.id].sort());
    assert.equal(response.text.includes("99999"), false, "WhatsApp nao pode vazar na busca publica");
    assert.deepEqual(response.body.latestResponses, {});
  });

  test("busca com varios convites devolve um item por familia", async () => {
    await family("Familia Mult A", [["Carla Mult", false], ["Caio Mult", false]]);
    await family("Familia Mult B", [["Cesar Mult", false]]);
    const response = await lookupByName(`Mult ${tag}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.matches.length, 2);
  });

  test("busca: nome curto 400, inexistente 404, guestId inexistente 404", async () => {
    assert.equal((await lookupByName("ab")).status, 400);
    assert.equal((await lookupByName(`ninguem-${tag}`)).status, 404);
    assert.equal((await lookupById("guest_inexistente")).status, 404);
  });

  test("busca trata % e _ como texto (nao lista a lista de convidados)", async () => {
    for (const term of ["___", "%%%", "_%_", "a_b%"]) {
      const response = await lookupByName(term);
      assert.equal(response.status, 404, `"${term}" devolveu ${response.status}: ${response.text.slice(0, 120)}`);
    }
  });

  test("RSVP da familia e registrado, aparece na busca seguinte e envia emails", async () => {
    mock.reset();
    const [ana, beto] = await family("Familia Rsvp", [["Ana Rsvp", false], ["Beto Rsvp", true]]);
    const response = await rsvp({
      lookupGuestId: ana.id,
      guestName: "Ana",
      email: "ana-rsvp@example.com",
      note: "Mal podemos esperar!",
      guests: [
        { guestId: ana.id, attendance: "confirmed" },
        { guestId: beto.id, attendance: "declined" },
      ],
    });
    assert.equal(response.status, 200, response.text);
    const after = await lookupById(ana.id);
    assert.deepEqual(after.body.latestResponses, { [ana.id]: "confirmed", [beto.id]: "declined" });
    const [row] = await rowsFor(ana.id);
    assert.equal(row.attendance, "confirmed");
    assert.equal(row.guest_count, 1);
    assert.equal(mock.emailsTo("ana-rsvp@example.com").length, 1, "email de confirmacao ao convidado");
    assert.equal(mock.emails.filter((email) => Array.isArray(email.to)).length, 1, "aviso aos noivos");
  });

  test("convidado que ja respondeu nao responde de novo", async () => {
    const [guest] = await family("", [["Dani Repete", false]]);
    const body = { lookupGuestId: guest.id, guestName: "Dani", email: "d@example.com", guests: [{ guestId: guest.id, attendance: "confirmed" }] };
    assert.equal((await rsvp(body)).status, 200);
    const again = await rsvp({ ...body, guests: [{ guestId: guest.id, attendance: "declined" }] });
    assert.equal(again.status, 409, again.text);
    assert.equal(again.body.error.code, "ALREADY_RESPONDED");
    assert.match(again.body.error.message, /Dani Repete/);
    assert.equal((await rowsFor(guest.id)).length, 1);
  });

  test("familia pode responder em partes: quem ja respondeu fica bloqueado, o resto nao", async () => {
    const [eva, fabio] = await family("Familia Partes", [["Eva Partes", false], ["Fabio Partes", false]]);
    assert.equal((await rsvp({ lookupGuestId: eva.id, guestName: "Eva", email: "e@example.com", guests: [{ guestId: eva.id, attendance: "confirmed" }] })).status, 200);
    const second = await rsvp({ lookupGuestId: fabio.id, guestName: "Fabio", email: "f@example.com", guests: [{ guestId: fabio.id, attendance: "declined" }] });
    assert.equal(second.status, 200, second.text);
    const latest = (await lookupById(eva.id)).body.latestResponses;
    assert.deepEqual(latest, { [eva.id]: "confirmed", [fabio.id]: "declined" });
  });

  test("nao permite responder por convidado de outro convite", async () => {
    const [gabi] = await family("", [["Gabi Outro", false]]);
    const [hugo] = await family("", [["Hugo Outro", false]]);
    const response = await rsvp({ lookupGuestId: gabi.id, guestName: "Gabi", email: "g@example.com", guests: [{ guestId: hugo.id, attendance: "confirmed" }] });
    assert.equal(response.status, 400, response.text);
    assert.equal(response.body.error.code, "GUEST_NOT_IN_INVITE");
    assert.equal((await rowsFor(hugo.id)).length, 0);
  });

  test("convite inexistente ou convidado removido nao pode responder", async () => {
    const unknown = await rsvp({ lookupGuestId: "guest_inexistente", guestName: "Xavier", email: "x@example.com", guests: [{ guestId: "guest_inexistente", attendance: "confirmed" }] });
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.body.error.code, "INVITE_NOT_FOUND");

    const [ivo] = await family("", [["Ivo Removido", false]]);
    assert.equal((await api(`/api/admin/guest-list/${ivo.id}`, { method: "DELETE", cookie: admin })).status, 200);
    assert.equal((await lookupByName(`Ivo Removido ${tag}`)).status, 404);
    const removed = await rsvp({ lookupGuestId: ivo.id, guestName: "Ivo", email: "i@example.com", guests: [{ guestId: ivo.id, attendance: "confirmed" }] });
    assert.equal(removed.status, 404, removed.text);
  });

  test("mesmo convidado repetido no envio e rejeitado e nada e gravado", async () => {
    const [joao] = await family("", [["Joao Duplo", false]]);
    const response = await rsvp({
      lookupGuestId: joao.id,
      guestName: "Joao",
      email: "j@example.com",
      guests: [
        { guestId: joao.id, attendance: "confirmed" },
        { guestId: joao.id, attendance: "confirmed" },
        { guestId: joao.id, attendance: "declined" },
      ],
    });
    assert.equal(response.status, 400, `esperava 400, veio ${response.status}`);
    assert.equal((await rowsFor(joao.id)).length, 0);
  });

  test("envios simultaneos do mesmo convite gravam uma unica resposta (5 rodadas)", async () => {
    for (let round = 0; round < 5; round += 1) {
      const [mae, filho] = await family(`Familia Corrida ${round}`, [[`Mae Corrida ${round}`, false], [`Filho Corrida ${round}`, true]]);
      const body = (lookup) => ({
        lookupGuestId: lookup.id,
        guestName: "Corrida",
        email: "c@example.com",
        guests: [{ guestId: mae.id, attendance: "confirmed" }, { guestId: filho.id, attendance: "confirmed" }],
      });
      const responses = await Promise.all([rsvp(body(mae)), rsvp(body(filho)), rsvp(body(mae)), rsvp(body(filho))]);
      const ok = responses.filter((response) => response.status === 200).length;
      assert.equal(ok, 1, `rodada ${round}: esperava 1 sucesso, vieram ${responses.map((response) => response.status).join(",")}`);
      assert.equal((await rowsFor(mae.id)).length, 1, `rodada ${round}: respostas duplicadas gravadas`);
    }
  });

  test("validacao: email invalido, recado longo e lista vazia sao recusados", async () => {
    const [lia] = await family("", [["Lia Valida", false]]);
    const base = { lookupGuestId: lia.id, guestName: "Lia", email: "l@example.com", guests: [{ guestId: lia.id, attendance: "confirmed" }] };
    assert.equal((await rsvp({ ...base, email: "nao-e-email" })).status, 400);
    assert.equal((await rsvp({ ...base, note: "x".repeat(601) })).status, 400);
    assert.equal((await rsvp({ ...base, guests: [] })).status, 400);
    assert.equal((await rsvp({ ...base, guests: [{ guestId: lia.id, attendance: "talvez" }] })).status, 400);
    assert.equal((await rowsFor(lia.id)).length, 0);
  });

  test("painel da cerimonialista e da noiva/noivo refletem confirmados, recusados, pendentes e criancas", async () => {
    const [pai, filha, tia] = await family("Familia Painel", [["Pai Painel", false], ["Filha Painel", true], ["Tia Painel", false]]);
    await rsvp({
      lookupGuestId: pai.id,
      guestName: "Pai",
      email: "p@example.com",
      note: "Recado do painel",
      guests: [
        { guestId: pai.id, attendance: "confirmed" },
        { guestId: filha.id, attendance: "confirmed" },
      ],
    });
    const statuses = await presenceStatuses();
    assert.equal(statuses[pai.guestName], "confirmed");
    assert.equal(statuses[filha.guestName], "confirmed");
    assert.equal(statuses[tia.guestName], "pending");

    const { cookie: cerimonial } = await login("cerimonial");
    const dashboard = await api("/cerimonial/dashboard", { cookie: cerimonial });
    assert.equal(dashboard.status, 200);
    assert.ok(dashboard.text.includes(pai.guestName));
    const guestsPage = await api("/admin/convidados", { cookie: admin });
    assert.equal(guestsPage.status, 200);
    assert.ok(guestsPage.text.includes("Recado do painel"), "recado do RSVP aparece para os noivos");
  });

  // Le o status calculado pelo painel (mesma fonte da tela da cerimonialista).
  async function presenceStatuses() {
    const { cookie: cerimonial } = await login("cerimonial");
    const html = (await api("/cerimonial/dashboard", { cookie: cerimonial })).text.replace(/\\"/g, '"');
    const statuses = {};
    for (const match of html.matchAll(/"guestName":"([^"]+)"[^{}]*?"status":"(confirmed|declined|pending)"/g)) {
      statuses[match[1]] = match[2];
    }
    return statuses;
  }
}
