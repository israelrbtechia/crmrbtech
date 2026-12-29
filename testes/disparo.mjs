// Teste do servidor (sem rede): disparo de oferta. A oferta do dono sai exatamente como ele escreveu,
// com uma abertura curta da IA; quando a IA falha, sai com "Oi, Nome!"; falhas mostram o motivo.
// Rode com: node testes/disparo.mjs
import { linhas, enviados, simulado, falhas, ok } from "./simulado.mjs";

const { CONFIG_PADRAO } = await import("../nucleo/negocio.js");
const { iniciarDisparo, processarDisparo, statusDisparo, controlarDisparo, previaDisparo } = await import("../lib/atendimento.js");

const OFERTA = `*Vira o ano de iPhone novo na mão* 📱

✅ *iPhone 13* Bateria 86%
R$ 1.987 no Pix ou 12x de R$ 187,11 no cartão

✅ *iPhone 13 Pro Max 256GB* Bateria 90%
R$ 2.797 no Pix ou 12x de R$ 263,38 no cartão

✅ *iPhone 15 Pro 512GB* Bateria 90%
R$ 3.857 no Pix ou 12x de R$ 363,20 no cartão

Seminovos testados, com 6 meses de garantia
Teu iPhone usado entra na troca
Atendimento com hora marcada hoje e amanhã.

Me chama e diz qual te interessou: (48) 99675-3360
*RBTech | Florianópolis*`;

const ontem = new Date(Date.now() - 864e5).toISOString();
const cfg = structuredClone(CONFIG_PADRAO);
cfg.followup = { ...cfg.followup, horaInicio: 0, horaFim: 24, domingo: true, parado: false };
cfg.dono = { ...cfg.dono, whatsapp: "5548900000000" };
linhas.set("config", cfg);
const cli = (id, nome, tel, extra = {}) => ({ id, nome, telefone: tel, zap: tel, origem: "whatsapp", estagio: "atendimento", categoria: "compra", interesse: "iPhone 13", modo: "geral", criadoEm: ontem, atualizadoEm: ontem, fu: {}, ...extra });
linhas.set("contatos", [
  cli("p1", "Paula Souza", "5548911110001"),
  cli("p2", "Rui", "5548911110002", { interesse: "iPhone 15 Pro" }),
  cli("p3", ".", "5548911110003"), // nome sem letras
  cli("p4", "Lia", "5548911110004"), // a IA devolve abertura com preço: usa a de reserva
  cli("p5", "Teo", "5548911110005"), // o WhatsApp recusa o número
]);
for (const id of ["p1", "p2", "p3", "p4", "p5"]) linhas.set(`conv:${id}`, { mensagens: [{ id: id + "a", de: "cliente", texto: "quanto tá o 13?", em: ontem, naIA: true }, { id: id + "b", de: "ia", texto: "Tá R$ 1.987 no Pix", em: ontem }], api: [], notas: [] });

// A IA: abertura pessoal; para a Lia, uma abertura ruim (com preço); o atendimento normal diria [SEM RESPOSTA].
simulado.responderIA = (corpo, sys) => {
  if (/SÓ a primeira frase/.test(sys)) {
    const txt = JSON.stringify(corpo.messages);
    if (/Lia/.test(txt)) return JSON.stringify({ abertura: "Oi Lia! O 13 tá R$ 1.987, olha só" });
    const nome = (txt.match(/Cliente: ([A-Za-zÀ-ú]+)/) || [])[1];
    return JSON.stringify({ abertura: nome ? `Oi ${nome}! Lembrei de ti, que tava de olho no iPhone 🎄` : "Opa! Lembrei de ti, que tava de olho no iPhone 🎄" });
  }
  return "[SEM RESPOSTA]";
};
simulado.falharEnvioPara.add("5548911110005");

console.log("\n1) Disparo com a oferta do dono");
const pv = await previaDisparo({ publico: "naocompraram", limite: 50 });
ok(pv.total === 5, `prévia: ${pv.total} cliente(s)`);
const d0 = await iniciarDisparo({ oferta: OFERTA, publico: "naocompraram", limite: 50, iaResponde: true });
ok(d0.total === 5 && d0.oferta === OFERTA, "a oferta inteira (com quebras de linha) foi guardada sem cortar");
await processarDisparo({ intervalo: [0, 0], tempoMs: 200e3 });
const st = (await statusDisparo()).disparo;
ok(st.enviados === 4 && st.falhas === 1, `4 enviadas e 1 falha (${st.enviados} enviadas, ${st.falhas} falha)`);
const para = (tel) => enviados.find((e) => e.phone === tel)?.message || "";
ok(para("5548911110001").endsWith(OFERTA) && para("5548911110002").endsWith(OFERTA), "a oferta saiu exatamente como o dono escreveu (negrito, emojis, linhas, preços)");
ok(/^Oi Paula! Lembrei de ti/.test(para("5548911110001")) && /^Oi Rui!/.test(para("5548911110002")), "com a abertura pessoal da IA em cima");
ok(/^Opa! Lembrei de ti/.test(para("5548911110003")) && !/Oi \./.test(para("5548911110003")), "nome sem letras: a IA não chama pelo nome");
ok(/^Oi, Lia! Tudo bem\? 😊\n\n/.test(para("5548911110004")) && !/R\$ 1\.987, olha/.test(para("5548911110004")), "abertura da IA com preço é trocada pela de reserva (a mensagem sai do mesmo jeito)");
ok(st.ultimasFalhas?.[0]?.nome === "Teo" && /Z-API/.test(st.ultimasFalhas[0].erro), `a falha mostra quem e por quê ("${st.ultimasFalhas?.[0]?.erro}")`);
const p1 = linhas.get("contatos").find((c) => c.id === "p1");
ok(p1.ofertaEm?.id === d0.id && new Date(p1.ofertaIaAte) > new Date(), "cliente marcado: não recebe outra por 3 dias e a IA atende a resposta");
ok(linhas.get("conv:p1").mensagens.some((m) => m.de === "ia" && m.followup === "oferta" && m.texto.endsWith(OFERTA)), "a mensagem entra na conversa do CRM como \"oferta\"");
ok(linhas.get("conv:p1").notas.some((n) => /OFERTA DO DONO já enviada/.test(n)), "a IA fica sabendo da oferta para continuar a conversa");

console.log("\n2) Tentar de novo quem falhou");
simulado.falharEnvioPara.clear();
const d1 = await controlarDisparo("refazer");
ok(d1.status === "rodando" && d1.faltam === 1 && d1.falhas === 0, "quem falhou voltou para a fila");
await processarDisparo({ intervalo: [0, 0], tempoMs: 200e3 });
const st2 = (await statusDisparo()).disparo;
ok(st2.status === "concluido" && st2.enviados === 5 && para("5548911110005").endsWith(OFERTA), "agora foi e o disparo terminou");
ok(enviados.some((e) => e.phone === "5548900000000" && /Disparo da oferta concluído: \*5\*/.test(e.message)), "o dono recebe o resumo no WhatsApp");

console.log("\n2b) O disparo não depende do \"Parar follow-ups\"");
{
  const c = linhas.get("config"); c.followup = { ...c.followup, parado: true }; linhas.set("config", c);
  const cs = linhas.get("contatos"); cs.push(cli("r1", "Rita", "5548911130001")); linhas.set("contatos", cs);
  linhas.set("conv:r1", { mensagens: [{ id: "r1a", de: "cliente", texto: "e o 13?", em: ontem, naIA: true }], api: [], notas: [] });
  const dp = await iniciarDisparo({ oferta: OFERTA, publico: "naocompraram", limite: 50 });
  await processarDisparo({ intervalo: [0, 0], tempoMs: 200e3 });
  const s2 = (await statusDisparo()).disparo;
  ok(dp.total === 1 && s2.status === "concluido" && para("5548911130001").endsWith(OFERTA) && !/Follow-ups parados/.test(s2.aviso), "com os follow-ups parados, o disparo continua mandando");
  c.followup = { ...c.followup, parado: false }; linhas.set("config", c);
}

console.log("\n3) Editar a mensagem com o disparo em andamento");
{
  const { mesclarChave } = await import("../nucleo/negocio.js");
  const NOVA = `*Última chamada de 2026* 🥂\n\n✅ *iPhone 13* R$ 1.890 no Pix\nSó até 31/12!`;
  const cs = linhas.get("contatos");
  for (const [id, nome, tel] of [["q1", "Ana", "5548911120001"], ["q2", "Bruno", "5548911120002"], ["q3", "Caio", "5548911120003"]]) {
    cs.push(cli(id, nome, tel));
    linhas.set(`conv:${id}`, { mensagens: [{ id: id + "a", de: "cliente", texto: "e o 13?", em: ontem, naIA: true }], api: [], notas: [] });
  }
  linhas.set("contatos", cs);
  const d3 = await iniciarDisparo({ oferta: OFERTA, publico: "naocompraram", limite: 50 });
  ok(d3.total === 3, "novo disparo para 3 clientes");
  // Logo depois da 1ª mensagem sair, o dono edita (o servidor está no meio do disparo).
  let editou = null;
  simulado.aoEnviar = async (corpo) => { if (!editou && corpo.phone.startsWith("554891112")) editou = await controlarDisparo("editar", { oferta: NOVA }); };
  await processarDisparo({ intervalo: [0, 0], tempoMs: 200e3 });
  simulado.aoEnviar = null;
  const msgs = ["5548911120001", "5548911120002", "5548911120003"].map(para);
  ok(editou?.editadoEm && editou.oferta === NOVA, "a edição foi aceita no meio do disparo");
  ok(msgs[0].endsWith(OFERTA) && msgs[1].endsWith(NOVA) && msgs[2].endsWith(NOVA), "a 1ª saiu com a mensagem antiga e as próximas com a nova");
  const st3 = (await statusDisparo()).disparo;
  ok(st3.status === "concluido" && st3.oferta === NOVA && st3.enviadosAntesDaEdicao === 1, "o disparo terminou com a mensagem nova guardada (1 saiu antes da edição)");
  let erro = ""; try { await controlarDisparo("editar", { oferta: NOVA + " ." }); } catch (e) { erro = e.message; }
  ok(/já terminou/.test(erro), "disparo que já terminou não é editado");
  // A gravação do servidor que chega depois não desfaz a edição.
  const base = { id: "x", oferta: "A", status: "rodando", fila: ["1", "2"], enviados: [] };
  const doServidor = { ...base, fila: ["2"], enviados: [{ id: "1" }] };
  const editado = { ...base, oferta: "B", editadoEm: "agora", edicoes: 1 };
  const junto = mesclarChave("disparo", base, doServidor, editado);
  ok(junto.oferta === "B" && junto.fila.join() === "2" && junto.enviados.length === 1, "edição e envio ao mesmo tempo: fica a mensagem nova e o progresso do envio");
}

ok(![...linhas.keys()].some((k) => k.startsWith("_trava:")), "nenhuma trava esquecida");
console.log(falhas.length ? `\nFALHAS (${falhas.length}):\n- ${falhas.join("\n- ")}` : "\nDISPARO: TODAS AS VERIFICAÇÕES PASSARAM");
process.exit(falhas.length ? 1 : 0);
