import { waitUntil } from "@vercel/functions";
import { usuarioDoCrm } from "../lib/auth.js";
import { statusTime, acaoTime, configTime } from "../lib/atendimento.js";

/** Time comercial (/time): o prédio com os agentes. GET = o que cada um está fazendo; POST = pedir uma tarefa. */
export async function GET(request) {
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
  return Response.json(await statusTime(), { headers: { "cache-control": "no-store" } });
}
export async function POST(request) {
  const acesso = await usuarioDoCrm(request);
  if (!acesso.ok) return Response.json({ erro: acesso.mensagem }, { status: acesso.status });
  const { acao, valor } = await request.json().catch(() => ({}));
  if (["parar-fu", "retomar-fu", "estrategista"].includes(acao)) return Response.json(await configTime(acao, valor));
  if (!["etiquetar", "separar", "reler"].includes(acao)) return Response.json({ erro: "Ação inválida." }, { status: 400 });
  waitUntil(acaoTime(acao).catch((e) => console.error("time:", e)));
  return Response.json({ ok: true, iniciado: acao });
}
