import { waitUntil } from "@vercel/functions";
import { usuarioDoCrm } from "../lib/auth.js";
import { lerModo, trocarModo, statusTime, acaoTime, configTime } from "../lib/atendimento.js";
import { MODOS_GERAIS } from "../nucleo/negocio.js";

/**
 * Botão de modo (/modo): quem responde durante o dia. À noite a IA responde sozinha.
 * Com ?alvo=time, atende a página do time comercial (/time): status dos agentes e tarefas.
 * (Fica na mesma função para não passar do limite de funções do plano da Vercel.)
 */
const ehTime = (request) => new URL(request.url).searchParams.get("alvo") === "time";
export async function GET(request) {
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
  if (ehTime(request)) return Response.json(await statusTime(), { headers: { "cache-control": "no-store" } });
  return Response.json(await lerModo(), { headers: { "cache-control": "no-store" } });
}
export async function POST(request) {
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
  if (ehTime(request)) {
    const { acao, valor } = await request.json().catch(() => ({}));
    if (["parar-fu", "retomar-fu", "estrategista"].includes(acao)) return Response.json(await configTime(acao, valor));
    if (!["etiquetar", "separar", "reler", "followup"].includes(acao)) return Response.json({ erro: "Ação inválida." }, { status: 400 });
    waitUntil(acaoTime(acao).catch((e) => console.error("time:", e)));
    return Response.json({ ok: true, iniciado: acao });
  }
  const { modoDia } = await request.json().catch(() => ({}));
  if (!MODOS_GERAIS[modoDia]) return Response.json({ erro: "Modo inválido." }, { status: 400 });
  return Response.json(await trocarModo(modoDia));
}
