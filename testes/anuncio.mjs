// Teste do servidor (sem rede): lead de anúncio chega pelo webhook e a IA responde sozinha.
// Banco (Supabase), Z-API e IA são simulados. Rode com: node testes/anuncio.mjs
process.env.SUPABASE_URL = "https://teste.supabase.co";
process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_teste";
process.env.SUPABASE_EMAIL = "crm@teste";
process.env.SUPABASE_SENHA = "x";
process.env.ANTHROPIC_API_KEY = "sk-teste";
process.env.ZAPI_INSTANCIA = "INST";
process.env.ZAPI_TOKEN = "TOK";

const linhas = new Map(); // chave -> valor
const enviados = []; const pedidosIA = []; let respostaOrigem = false;
const falhas = []; const ok = (c, m) => { if (!c) { falhas.push(m); console.log("  ✘", m); } else console.log("  ✔", m); };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const msgIA = (texto, model) => json({ id: "msg", type: "message", role: "assistant", model, stop_reason: "end_turn", stop_details: null, usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: texto }] });

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  const m = (opts.method || "GET").toUpperCase();
  if (u.hostname === "teste.supabase.co") {
    if (u.pathname === "/auth/v1/token") return json({ access_token: `h.${Buffer.from(JSON.stringify({ sub: "u1" })).toString("base64url")}.s`, expires_in: 3600, user: { id: "u1" } });
    if (u.pathname === "/rest/v1/crm_dados") {
      const q = u.searchParams;
      if (m === "GET") {
        const chaves = (q.get("chave") || "").replace(/^in\.\(|\)$/g, "").split(",").map((x) => x.replace(/^"|"$/g, ""));
        return json(chaves.filter((k) => linhas.has(k)).map((k) => ({ chave: k, valor: linhas.get(k) })));
      }
      if (m === "POST") {
        const ignorar = /ignore-duplicates/.test(opts.headers?.Prefer || "");
        const novos = [];
        for (const l of JSON.parse(opts.body)) { if (ignorar && linhas.has(l.chave)) continue; linhas.set(l.chave, l.valor); novos.push(l); }
        return json(/return=representation/.test(opts.headers?.Prefer || "") ? novos : [], 201);
      }
      if (m === "DELETE") {
        const c = q.get("chave") || "";
        if (c.startsWith("eq.")) linhas.delete(decodeURIComponent(c.slice(3)));
        return new Response(null, { status: 204 });
      }
    }
  }
  if (u.hostname === "api.z-api.io") {
    const corpo = opts.body ? JSON.parse(opts.body) : {};
    if (/send-text$/.test(u.pathname)) { enviados.push(corpo); return json({ messageId: "Z" + enviados.length, zaapId: "z" }); }
    return json({});
  }
  if (u.hostname === "api.anthropic.com") {
    const corpo = JSON.parse(opts.body);
    pedidosIA.push(corpo);
    const sys = JSON.stringify(corpo.system);
    if (/chegou por tráfego pago/.test(sys)) return msgIA(JSON.stringify({ anuncio: respostaOrigem, motivo: respostaOrigem ? "pergunta de botão de anúncio" : "conhecido do dono" }), corpo.model);
    if (corpo.output_config?.format?.schema?.properties?.itens) return msgIA(JSON.stringify({ itens: [] }), corpo.model);
    return msgIA("Chegou a sua vez! Tá buscando algum modelo específico hoje? 😉", corpo.model);
  }
  throw new Error("fetch inesperado " + u);
};

const { dadosAnuncio, lerAviso } = await import("../lib/zapi.js");
const { CONFIG_PADRAO, fraseDeAnuncio } = await import("../nucleo/negocio.js");
const { receberAviso } = await import("../lib/atendimento.js");

console.log("\n1) Dados do anúncio no aviso do WhatsApp");
ok(dadosAnuncio({ text: { message: "oi" }, externalAdReply: { title: "Encontre seu iPhone na RB Tech", sourceUrl: "https://fb.me/5eR19v2PY" } })?.titulo === "Encontre seu iPhone na RB Tech", "Z-API: externalAdReply");
ok(dadosAnuncio({ message: { contents: [{ type: "TEXT", message: "oi", context: { external_ad_reply: { title: "Encontre seu iPhone", source_url: "https://www.instagram.com/p/DfijRYLgmVp/" } } }] } })?.link.includes("instagram.com"), "Omni: external_ad_reply (com sublinhado)");
ok(Boolean(dadosAnuncio({ message: { metadata: { referral: { headline: "RB Tech", source_type: "ad" } } } })), "Omni: referral");
ok(Boolean(dadosAnuncio({ message: { metadata: { entry_point_conversion_source: "ctwa_ad" } } })), "origem da conversa ctwa_ad");
ok(Boolean(dadosAnuncio({ message: { metadata: { ctwa_clid: "ARAkLkA8rmlFeiCktEJQ" } } })), "ctwa_clid (clique no anúncio)");
ok(dadosAnuncio({ text: { message: "oi" }, phone: "5548", senderName: "Ana", photo: "https://x/y.jpg" }) === null, "mensagem comum não vira anúncio");

console.log("\n2) Perguntas prontas dos anúncios da Meta");
for (const t of ["Qual é o preço do iPhone mais barato?", "Quais são os modelos de iPhones disponíveis?", "Olá! Posso obter mais informações sobre isso?"]) ok(fraseDeAnuncio(t), `reconhece: "${t}"`);
for (const t of ["Oi boa tarde", "Qual valor do 16 pro.max", "quanto fica pra trocar a tela do iphone mais barato que vocês têm aí?"]) ok(!fraseDeAnuncio(t), `não confunde: "${t}"`);

// Estado do CRM: IA ligada só para lead de anúncio, dia em "IA sugere" (o padrão), noite desligada.
const ontem = new Date(Date.now() - 864e5).toISOString();
const antigo = new Date(Date.now() - 20 * 864e5).toISOString();
linhas.set("config", { ...structuredClone(CONFIG_PADRAO), atendimento: { ...CONFIG_PADRAO.atendimento, modoDia: "sugerir", noiteAtiva: false, quemAtende: "anuncio", ativoDesde: new Date(Date.now() - 30 * 864e5).toISOString() }, dono: { ...CONFIG_PADRAO.dono, whatsapp: "5548900000000" }, saudacao: { ...CONFIG_PADRAO.saudacao, ativa: true }, ia: { ...CONFIG_PADRAO.ia, espera: 0 } });
linhas.set("contatos", [
  { id: "ant", nome: "Nunes", telefone: "5548988771836", zap: "5548988771836", origem: "whatsapp-historico", estagio: "novo", criadoEm: antigo, atualizadoEm: antigo, fu: {} },
  { id: "rec", nome: "Carla", telefone: "5548999130000", zap: "5548999130000", origem: "whatsapp-historico", estagio: "atendimento", categoria: "compra", criadoEm: antigo, atualizadoEm: ontem, fu: {} },
]);
linhas.set("conv:ant", { mensagens: [{ id: "a1", de: "cliente", texto: "oi", em: antigo, naIA: true, historico: true }], api: [], notas: [] });
linhas.set("conv:rec", { mensagens: [{ id: "r1", de: "cliente", texto: "e o 13?", em: ontem, naIA: true }, { id: "r2", de: "dono", texto: "tenho sim", em: ontem }], api: [], notas: [] });

let seq = 0;
const aviso = (phone, texto, extra = {}) => lerAviso({ type: "ReceivedCallback", phone, senderName: "Cliente", messageId: `M${++seq}`, momment: Date.now(), text: { message: texto }, ...extra });
const contato = (tel) => linhas.get("contatos").find((c) => c.zap === tel);
const enviouPara = (tel, desde) => enviados.slice(desde).some((e) => e.phone === tel && /modelo específico/.test(e.message));

console.log("\n3) Cliente NOVO com a pergunta pronta do anúncio (sem os dados do anúncio no aviso), de dia em \"IA sugere\"");
let n = enviados.length;
await receberAviso(aviso("5548984710001", "Qual é o preço do iPhone mais barato?"), { esperaMs: 0 });
ok(contato("5548984710001")?.origemLead === "anuncio", "marcado como lead de anúncio");
ok(enviouPara("5548984710001", n), "a IA respondeu sozinha pelo WhatsApp (não ficou só como rascunho)");
ok(!enviados.slice(n).some((e) => /agilizar seu atendimento/.test(e.message)), "sem o menu de boas-vindas (qualifica direto)");

console.log("\n4) Contato ANTIGO (já estava no WhatsApp) que voltou por um anúncio");
n = enviados.length;
await receberAviso(aviso("5548988771836", "Quais são os modelos de iPhones disponíveis?"), { esperaMs: 0 });
ok(contato("5548988771836")?.origemLead === "anuncio", "marcado como lead de anúncio mesmo sendo contato antigo");
ok(enviouPara("5548988771836", n), "a IA respondeu sozinha");

console.log("\n5) Novo, com os dados do anúncio no aviso e pergunta livre (\"Qual valor do 16 pro.max\")");
n = enviados.length;
await receberAviso(aviso("5548999135555", "Qual valor do 16 pro.max", { externalAdReply: { title: "Encontre seu iPhone na RB Tech", sourceUrl: "https://www.instagram.com/p/DfijRYLgmVp/" } }), { esperaMs: 0 });
ok(contato("5548999135555")?.anuncio?.titulo === "Encontre seu iPhone na RB Tech" && enviouPara("5548999135555", n), "pegou o anúncio pelos dados e a IA respondeu");

console.log("\n6) Novo SEM sinal de anúncio: a IA lê a conversa e decide");
respostaOrigem = true; n = enviados.length;
await receberAviso(aviso("5548999136666", "Boa tarde, esse 13 ainda tem?"), { esperaMs: 0 });
ok(contato("5548999136666")?.origemLead === "anuncio" && enviouPara("5548999136666", n), "a IA percebeu que veio de anúncio e respondeu");
respostaOrigem = false; n = enviados.length;
await receberAviso(aviso("5548999137777", "Oi Israel, é o Pedro, amigo do teu irmão"), { esperaMs: 0 });
ok(contato("5548999137777")?.origemLead !== "anuncio" && !enviouPara("5548999137777", n) && enviados.slice(n).some((e) => e.phone === "5548900000000" && /Cliente novo/.test(e.message)), "conhecido do dono: a IA não responde e avisa o dono");

console.log("\n7) Conversa que já estava rolando ontem não vira anúncio por causa da frase");
n = enviados.length;
await receberAviso(aviso("5548999130000", "Qual o preço do iPhone mais barato"), { esperaMs: 0 });
ok(contato("5548999130000")?.origemLead !== "anuncio" && !enviouPara("5548999130000", n), "cliente antigo no meio da conversa continua com o dono");

console.log("\n8) Desligando \"A IA responde sozinha quem vem de anúncio\"");
{ const c = linhas.get("config"); c.anuncio = { ...c.anuncio, auto: false }; linhas.set("config", c); }
n = enviados.length;
await receberAviso(aviso("5548999138888", "Qual é o preço do iPhone mais barato?"), { esperaMs: 0 });
const conv8 = linhas.get(`conv:${contato("5548999138888").id}`);
ok(!enviouPara("5548999138888", n) && conv8.rascunho, "desligado: volta a ser só sugestão (rascunho) de dia");

ok(![...linhas.keys()].some((k) => k.startsWith("_trava:")), "nenhuma trava esquecida");
console.log(falhas.length ? `\nFALHAS (${falhas.length}):\n- ${falhas.join("\n- ")}` : "\nANÚNCIO: TODAS AS VERIFICAÇÕES PASSARAM");
process.exit(falhas.length ? 1 : 0);
