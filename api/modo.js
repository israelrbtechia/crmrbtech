import { waitUntil } from "@vercel/functions";
import { ambiente } from "../lib/ambiente.js";
import { usuarioDoCrm } from "../lib/auth.js";
import { lerModo, trocarModo, statusTime, acaoTime, configTime, verMarketing, previaDisparo, statusDisparo, iniciarDisparo, controlarDisparo, processarDisparo } from "../lib/atendimento.js";
import { MODOS_GERAIS } from "../nucleo/negocio.js";

/**
 * Botão de modo (/modo): quem responde durante o dia. À noite a IA responde sozinha.
 * Com ?alvo=time, atende a página do time comercial (/time): status dos agentes, tarefas e a pauta de marketing.
 * (Fica na mesma função para não passar do limite de funções do plano da Vercel.)
 */
const ehTime = (request) => new URL(request.url).searchParams.get("alvo") === "time";
const ehDisparo = (request) => new URL(request.url).searchParams.get("alvo") === "disparo";
/** Manda a próxima leva do disparo e, se ainda faltar, chama a próxima (cada chamada tem os seus 300 s). */
function continuarDisparo(request, sessao = "") {
  waitUntil((async () => {
    const r = await processarDisparo().catch((e) => { console.error("disparo:", e); return {}; });
    if (!r.continuar) return;
    const env = ambiente();
    const cron = process.env.CRON_SECRET?.trim();
    const u = new URL("/api/modo?alvo=disparo", request.url);
    if (!cron && env.ZAPI_WEBHOOK_SEGREDO) u.searchParams.set("chave", env.ZAPI_WEBHOOK_SEGREDO);
    const headers = { "content-type": "application/json", ...(cron ? { authorization: `Bearer ${cron}` } : {}), ...(sessao ? { "x-crm-sessao": sessao } : {}) };
    await fetch(u, { method: "POST", headers, body: JSON.stringify({ acao: "continuar" }), signal: AbortSignal.timeout(8000) }).catch((e) => console.error("disparo, próxima leva:", e.message));
  })());
}
/** A rotina diária chama a pauta de marketing aqui (cada chamada tem os seus 300 s). */
function chamadaInterna(request) {
  const env = ambiente();
  const cron = process.env.CRON_SECRET?.trim();
  if (cron && request.headers.get("authorization") === `Bearer ${cron}`) return true;
  return Boolean(env.ZAPI_WEBHOOK_SEGREDO) && new URL(request.url).searchParams.get("chave") === env.ZAPI_WEBHOOK_SEGREDO;
}
export async function GET(request) {
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
  if (ehDisparo(request)) {
    const q = new URL(request.url).searchParams;
    if (q.get("previa")) return Response.json(await previaDisparo({ publico: q.get("publico") || "todos", limite: Number(q.get("limite")) || 100 }), { headers: { "cache-control": "no-store" } });
    return Response.json(await statusDisparo(), { headers: { "cache-control": "no-store" } });
  }
  if (ehTime(request)) {
    const q = new URL(request.url).searchParams;
    if (q.get("ver") === "marketing") return Response.json(await verMarketing(q.get("data") || ""), { headers: { "cache-control": "no-store" } });
    return Response.json(await statusTime(), { headers: { "cache-control": "no-store" } });
  }
  return Response.json(await lerModo(), { headers: { "cache-control": "no-store" } });
}
export async function POST(request) {
  if (ehDisparo(request) && chamadaInterna(request)) {
    continuarDisparo(request, request.headers.get("x-crm-sessao") || "");
    return Response.json({ ok: true });
  }
  if (ehTime(request) && chamadaInterna(request)) {
    waitUntil(acaoTime("marketing").catch((e) => console.error("marketing:", e)));
    return Response.json({ ok: true, iniciado: "marketing" });
  }
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
  if (ehDisparo(request)) {
    const corpo = await request.json().catch(() => ({}));
    const sessao = request.headers.get("x-crm-sessao") || "";
    try {
      if (corpo.acao === "iniciar") { const d = await iniciarDisparo(corpo); continuarDisparo(request, sessao); return Response.json({ disparo: d }); }
      if (["pausar", "retomar", "cancelar", "refazer", "editar"].includes(corpo.acao)) { const d = await controlarDisparo(corpo.acao, corpo); if (["retomar", "refazer"].includes(corpo.acao)) continuarDisparo(request, sessao); return Response.json({ disparo: d }); }
      if (corpo.acao === "continuar") { continuarDisparo(request, sessao); return Response.json({ ok: true }); }
    } catch (e) { return Response.json({ erro: e.message }, { status: 400 }); }
    return Response.json({ erro: "Ação inválida." }, { status: 400 });
  }
  if (ehTime(request)) {
    const { acao, valor } = await request.json().catch(() => ({}));
    if (["parar-fu", "retomar-fu", "estrategista", "mkt-contas"].includes(acao)) return Response.json(await configTime(acao, valor));
    if (!["etiquetar", "separar", "reler", "followup", "marketing"].includes(acao)) return Response.json({ erro: "Ação inválida." }, { status: 400 });
    waitUntil(acaoTime(acao).catch((e) => console.error("time:", e)));
    return Response.json({ ok: true, iniciado: acao });
  }
  const { modoDia } = await request.json().catch(() => ({}));
  if (!MODOS_GERAIS[modoDia]) return Response.json({ erro: "Modo inválido." }, { status: 400 });
  return Response.json(await trocarModo(modoDia));
}
