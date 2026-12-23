import { ambiente } from "../lib/ambiente.js";
import { usuarioDoCrm } from "../lib/auth.js";
import { rotina, marketingDevido, disparoDevido } from "../lib/atendimento.js";

/**
 * Follow-ups e leads perdidos. Chamada pela agenda da Vercel (uma vez por dia, com CRON_SECRET),
 * pelo CRM aberto (a cada poucos minutos) ou por um agendador externo com ?chave=ZAPI_WEBHOOK_SEGREDO.
 */
async function autorizado(request) {
  const env = ambiente();
  const cron = process.env.CRON_SECRET?.trim();
  if (cron && request.headers.get("authorization") === `Bearer ${cron}`) return true;
  if (env.ZAPI_WEBHOOK_SEGREDO && new URL(request.url).searchParams.get("chave") === env.ZAPI_WEBHOOK_SEGREDO) return true;
  return (await usuarioDoCrm(request)).ok;
}
export async function GET(request) {
  if (!(await autorizado(request))) return Response.json({ erro: "não autorizado" }, { status: 401 });
  try {
    const r = await rotina({ limite: 3 });
    // Pauta de marketing do dia (uma vez, a partir das 8 h): roda numa chamada própria, com os seus 300 s.
    if (await marketingDevido().catch(() => false)) {
      const env = ambiente();
      const cron = process.env.CRON_SECRET?.trim();
      const u = new URL("/api/modo?alvo=time", request.url);
      if (!cron && env.ZAPI_WEBHOOK_SEGREDO) u.searchParams.set("chave", env.ZAPI_WEBHOOK_SEGREDO);
      if (cron || env.ZAPI_WEBHOOK_SEGREDO) r.marketing = await fetch(u, { method: "POST", headers: cron ? { authorization: `Bearer ${cron}` } : {}, signal: AbortSignal.timeout(8000) }).then((x) => x.status).catch((e) => e.message);
    }
    // Disparo de oferta parado no meio (a cadeia de chamadas caiu, ou abriu o horário de manhã): continua.
    if (await disparoDevido().catch(() => false)) {
      const env = ambiente();
      const cron = process.env.CRON_SECRET?.trim();
      const u = new URL("/api/modo?alvo=disparo", request.url);
      if (!cron && env.ZAPI_WEBHOOK_SEGREDO) u.searchParams.set("chave", env.ZAPI_WEBHOOK_SEGREDO);
      const sessao = request.headers.get("x-crm-sessao") || "";
      const headers = { "content-type": "application/json", ...(cron ? { authorization: `Bearer ${cron}` } : {}), ...(sessao ? { "x-crm-sessao": sessao } : {}) };
      if (cron || env.ZAPI_WEBHOOK_SEGREDO || sessao) r.disparo = await fetch(u, { method: "POST", headers, body: JSON.stringify({ acao: "continuar" }), signal: AbortSignal.timeout(8000) }).then((x) => x.status).catch((e) => e.message);
    }
    return Response.json(r);
  } catch (e) {
    console.error(e);
    return Response.json({ erro: e.message }, { status: 500 });
  }
}
export const POST = GET;
