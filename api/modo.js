import { waitUntil } from "@vercel/functions";
import { ambiente } from "../lib/ambiente.js";
import { usuarioDoCrm } from "../lib/auth.js";
import { lerModo, trocarModo, statusTime, acaoTime, configTime, verMarketing } from "../lib/atendimento.js";
import { MODOS_GERAIS } from "../nucleo/negocio.js";

/**
 * Botão de modo (/modo): quem responde durante o dia. À noite a IA responde sozinha.
 * Com ?alvo=time, atende a página do time comercial (/time): status dos agentes, tarefas e a pauta de marketing.
 * (Fica na mesma função para não passar do limite de funções do plano da Vercel.)
 */
const ehTime = (request) => new URL(request.url).searchParams.get("alvo") === "time";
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
  if (ehTime(request)) {
    const q = new URL(request.url).searchParams;
    if (q.get("ver") === "marketing") return Response.json(await verMarketing(q.get("data") || ""), { headers: { "cache-control": "no-store" } });
    return Response.json(await statusTime(), { headers: { "cache-control": "no-store" } });
  }
  return Response.json(await lerModo(), { headers: { "cache-control": "no-store" } });
}
export async function POST(request) {
  if (ehTime(request) && chamadaInterna(request)) {
    waitUntil(acaoTime("marketing").catch((e) => console.error("marketing:", e)));
    return Response.json({ ok: true, iniciado: "marketing" });
  }
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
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
