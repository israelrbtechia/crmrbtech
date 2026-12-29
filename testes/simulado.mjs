// Simulador do mundo de fora para os testes do servidor: Supabase (banco), Z-API e a IA.
// Importe ANTES de qualquer arquivo de lib/. Troque simulado.responderIA para mudar o que a IA responde.
process.env.SUPABASE_URL = "https://teste.supabase.co";
process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_teste";
process.env.SUPABASE_EMAIL = "crm@teste";
process.env.SUPABASE_SENHA = "x";
process.env.ANTHROPIC_API_KEY = "sk-teste";
process.env.ZAPI_INSTANCIA = "INST";
process.env.ZAPI_TOKEN = "TOK";

export const linhas = new Map(); // chave -> valor
export const enviados = []; export const pedidosIA = [];
export const simulado = { respostaOrigem: false, falharEnvioPara: new Set(), responderIA: null, aoEnviar: null };
export const falhas = []; export const ok = (c, m) => { if (!c) { falhas.push(m); console.log("  ✘", m); } else console.log("  ✔", m); };
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
export const msgIA = (texto, model) => json({ id: "msg", type: "message", role: "assistant", model, stop_reason: "end_turn", stop_details: null, usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: texto }] });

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
    if (/send-text$/.test(u.pathname)) { if (simulado.falharEnvioPara.has(corpo.phone)) return json({ error: "phone not exists" }, 400); enviados.push(corpo); if (simulado.aoEnviar) await simulado.aoEnviar(corpo); return json({ messageId: "Z" + enviados.length, zaapId: "z" }); }
    return json({});
  }
  if (u.hostname === "api.anthropic.com") {
    const corpo = JSON.parse(opts.body);
    pedidosIA.push(corpo);
    const sys = JSON.stringify(corpo.system);
    if (simulado.responderIA) { const r = simulado.responderIA(corpo, sys); if (r !== undefined) return msgIA(r, corpo.model); }
    if (/chegou por tráfego pago/.test(sys)) return msgIA(JSON.stringify({ anuncio: simulado.respostaOrigem, motivo: simulado.respostaOrigem ? "pergunta de botão de anúncio" : "conhecido do dono" }), corpo.model);
    if (corpo.output_config?.format?.schema?.properties?.itens) return msgIA(JSON.stringify({ itens: [] }), corpo.model);
    return msgIA("Chegou a sua vez! Tá buscando algum modelo específico hoje? 😉", corpo.model);
  }
  throw new Error("fetch inesperado " + u);
};

