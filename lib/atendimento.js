import Anthropic from "@anthropic-ai/sdk";
import { ambiente } from "./ambiente.js";
import * as banco from "./banco.js";
import { enviarTexto, enviarAudio } from "./zapi.js";
import { vozLigada, gerarFala, paraDataURL, transcreverLink } from "./voz.js";
import {
  criarNucleo, dataLocalISO, mesclar, soCumprimento, ehRespostaAutomatica, partesBR, migrarConfig, semTagsDeVoz, telefoneCompleto, CONFIG_PADRAO, ESTILO_PADRAO, partesDoTexto, MARCA_AUDIO, mesmoNumero, chaveNumero, soDigitos, uid, agoraISO,
} from "../nucleo/negocio.js";

/**
 * Atendimento no servidor, 24 horas: recebe o WhatsApp, roda a IA (o mesmo núcleo do navegador)
 * e responde conforme o modo (à noite, sozinha; de dia, o modo do botão /modo).
 */
const GERAIS = ["config", "catalogo", "contatos", "aprovacoes", "compromissos", "estilo", "donoZap", "log", "uso", "seq", "siteDados", "inspecoes"];
const clona = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
const textoParaFala = (t) => String(t).replace(MARCA_AUDIO, "").replace(/\*([^*\n]+)\*/g, "$1").replace(/(^|\s)_([^_\n]+)_/g, "$1$2").replace(/~([^~\n]+)~/g, "$1").replace(/[\p{Extended_Pictographic}️‍]/gu, "").replace(/[ \t]{2,}/g, " ").trim();

// ---------------------------------------------------------------- estado lido do Supabase
async function carregar(convIds = []) {
  const lido = await banco.ler([...GERAIS, ...convIds.map((id) => `conv:${id}`)]);
  const S = {
    config: mesclar(CONFIG_PADRAO, lido.get("config")),
    catalogo: lido.get("catalogo") || [],
    contatos: lido.get("contatos") || [],
    aprovacoes: lido.get("aprovacoes") || [],
    compromissos: lido.get("compromissos") || [],
    estilo: mesclar(ESTILO_PADRAO, lido.get("estilo")),
    donoZap: lido.get("donoZap") || [],
    log: lido.get("log") || [],
    uso: lido.get("uso") || {},
    seq: lido.get("seq") || { aprov: 0 },
    siteDados: lido.get("siteDados") || null,
    inspecoes: lido.get("inspecoes") || [],
    conv: {},
  };
  for (const id of convIds) if (lido.has(`conv:${id}`)) S.conv[id] = lido.get(`conv:${id}`);
  const sujos = new Set();
  const paraDono = [];
  const env = ambiente();
  const cliente = env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2 }) : null;
  const N = criarNucleo(S, {
    salvar: (...k) => k.forEach((x) => sujos.add(x)),
    chamarClaude: (params) => {
      if (!cliente) throw new Error("Falta ANTHROPIC_API_KEY na Vercel.");
      return cliente.beta.messages.create(params);
    },
    vozLigada,
    aoMensagemDono: (texto) => paraDono.push(texto),
    // Antes de mandar a resposta: se o cliente voltou a digitar, espera ele terminar.
    esperarCliente: async (contatoId) => {
      const c = S.contatos.find((x) => x.id === contatoId);
      if (c) await esperarClienteParar(c.zap || c.telefone, 45000);
    },
    // Mensagens do cliente que chegaram (pelo webhook) enquanto a IA escrevia: entram aqui e na
    // "base", para a junção saber que elas vieram da nuvem e só a marca "lida pela IA" é daqui.
    buscarNovas: async (contatoId) => {
      const k = `conv:${contatoId}`;
      const remoto = (await banco.ler([k])).get(k);
      const local = S.conv[contatoId];
      if (!remoto || !local) return;
      const tem = new Set(local.mensagens.map((m) => m.id));
      const chegaram = (remoto.mensagens || []).filter((m) => !tem.has(m.id) && m.de === "cliente");
      if (!chegaram.length) return;
      local.mensagens.push(...clona(chegaram));
      local.mensagens.sort((x, y) => String(x.em).localeCompare(String(y.em)));
      const b = base.get(k);
      if (b) { b.mensagens = [...(b.mensagens || []), ...clona(chegaram)]; }
    },
  });
  S.contatos.forEach((c) => N.completarContato(c));
  // A "base" é o estado já arrumado: assim só o que mudar de verdade conta como alteração.
  const base = new Map([...GERAIS.map((k) => [k, clona(S[k])]), ...convIds.filter((id) => S.conv[id]).map((id) => [`conv:${id}`, clona(S.conv[id])])]);
  // Regras da loja que mudaram desde a última vez (ex.: carregadores): entram nas instruções salvas.
  if (migrarConfig(S.config)) sujos.add("config");
  return { S, N, base, sujos, paraDono };
}
async function carregarConversas(E, ids) {
  const faltam = ids.filter((id) => !E.S.conv[id]);
  if (!faltam.length) return;
  const lido = await banco.ler(faltam.map((id) => `conv:${id}`));
  for (const id of faltam) {
    const v = lido.get(`conv:${id}`);
    if (v) { E.S.conv[id] = v; E.base.set(`conv:${id}`, clona(v)); }
  }
}
async function salvar(E) {
  const valores = new Map();
  for (const k of E.sujos) valores.set(k, k.startsWith("conv:") ? E.S.conv[k.slice(5)] : E.S[k]);
  E.sujos.clear();
  await banco.gravar(valores, E.base);
}
async function avisarDono(E) {
  const dono = telefoneCompleto(E.S.config.dono.whatsapp);
  const fila = E.paraDono.splice(0);
  if (!dono) return; // sem o WhatsApp do dono: as aprovações ficam só no CRM
  for (const texto of fila) await enviarTexto(dono, texto, 1).catch((e) => console.error("aviso ao dono:", e.message));
}
const telefoneDe = (c) => c.zap || c.telefone;
/** Nunca interromper: espera o cliente parar de digitar (ou gravar áudio), até maxMs. */
async function esperarClienteParar(telefone, maxMs = 60000) {
  if (!telefone) return 0;
  const inicio = Date.now();
  while (Date.now() - inicio < maxMs && (await banco.clienteDigitando(telefone).catch(() => false))) await pausa(2000);
  return Date.now() - inicio;
}

// ---------------------------------------------------------------- envia a resposta da IA
async function entregar(E, c, texto, extra = {}) {
  for (const [i, parte] of partesDoTexto(texto).entries()) {
    if (i) await pausa(800);
    const fala = parte.replace(MARCA_AUDIO, "").trim();
    if (!fala) continue;
    if (MARCA_AUDIO.test(parte) && vozLigada()) {
      try {
        const audio = paraDataURL(await gerarFala(textoParaFala(fala)));
        const r = await enviarAudio(telefoneDe(c), audio, 3);
        E.N.adicionarMensagem(c.id, "ia", semTagsDeVoz(fala), { ...extra, tipo: "audio", audio, zapId: r.id });
        continue;
      } catch (e) {
        E.N.evento(c.id, `⚠️ Não consegui mandar o áudio (${e.message}): foi como texto.`, { erro: true });
      }
    }
    const escrito = semTagsDeVoz(fala); // as marcações de emoção nunca vão escritas
    if (!escrito) continue;
    const r = await enviarTexto(telefoneDe(c), escrito, Math.min(8, 1 + Math.round(escrito.length / 40)));
    E.N.adicionarMensagem(c.id, "ia", escrito, { ...extra, zapId: r.id });
  }
}

// ---------------------------------------------------------------- atende uma conversa
/**
 * Roda a IA nesta conversa e responde conforme o modo.
 * rascunho: só sugere. forcar: atende mesmo em "só eu" (pedido do dono no CRM). followup: é um follow-up.
 */
export async function processarContato(contatoId, { rascunho = false, forcar = false, followup = false, enviar = false, campanha = null } = {}) {
  // Uma conversa por vez: se já tem alguém atendendo, espera um pouco.
  let travou = false;
  for (let i = 0; i < 20 && !(travou = await banco.travar(contatoId)); i++) await pausa(3000);
  if (!travou) return { ocupado: true };
  let E;
  try {
    E = await carregar([contatoId]);
    const c = E.N.contato(contatoId);
    if (!c) return { erro: "Contato não encontrado." };
    // enviar: ordem do dono pelo WhatsApp, vai na hora em qualquer modo.
    const base = campanha?.tipo === "posvenda" ? E.N.modoSemRegra(c) : E.N.modoEfetivo(c);
    // Follow-up automático ligado: a mensagem sai sozinha, como em "IA responde sozinha" (só "só eu respondo" fica de fora).
    const modo = rascunho ? "sugerir" : enviar ? "auto" : campanha && E.S.config.followup?.agente !== false && base !== "manual" ? "auto" : base;
    if (modo === "manual" && !forcar) return { modo, nada: true };
    let fu = null;
    if (campanha) fu = campanha.tipo === "followup"
      ? { ...E.N.prepararCampanha(campanha), n: campanha.etapa, total: campanha.total }
      : { ...E.N.prepararCampanha(campanha), n: { posvenda: "pós-venda", repescagem: "repescagem", diaseguinte: "dia seguinte", agendada: "reativação agendada", oferta: "oferta" }[campanha.tipo] || "reativação", total: 1 };
    else if (followup) {
      const est = E.N.estadoFollowup(c);
      if (est.situacao !== "devido") return { modo, nada: true };
      fu = E.N.prepararFollowup(c, est);
    }
    const extra = fu ? { followup: fu.n } : {};
    try {
      const { texto } = await E.N.executarAgente(contatoId, { extra });
      if (texto) {
        if (modo === "auto") await entregar(E, c, texto, extra);
        else E.N.guardarRascunho(contatoId, texto, extra);
      }
      if (fu) E.N.registrar(`Follow-up ${fu.n}/${fu.total} para ${E.N.nomeCli(c)}${modo === "auto" ? " enviado" : " sugerido"}.`);
      return { modo, texto };
    } catch (e) {
      fu?.desfazer();
      return { modo, erro: e.message };
    }
  } finally {
    if (E) {
      await avisarDono(E);
      await salvar(E).catch((e) => console.error("salvar:", e.message));
    }
    await banco.soltar(contatoId).catch(() => {});
  }
}

// ---------------------------------------------------------------- mensagem que chegou no WhatsApp
function guardarPar(E, contatoId, resposta) {
  const msgs = E.N.conversa(contatoId).mensagens;
  const antes = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.de === "evento") continue;
    if (m.de === "cliente") antes.unshift(m.texto);
    else if (antes.length) break;
  }
  E.S.estilo.pares.push({ cliente: antes.join("\n"), resposta, origem: "whatsapp", em: agoraISO() });
  E.S.estilo.pares = E.S.estilo.pares.slice(-4000);
  E.sujos.add("estilo");
}

/** Mensagem do dono (do celular dele ou da conversa consigo mesmo): resposta às aprovações. */
/**
 * Mensagem do dono (do WhatsApp pessoal dele): texto ou áudio (transcrito). O assistente do dono
 * responde aprovações e decisões e executa ordens no CRM. Devolve o que fazer depois.
 */
async function mensagemDoDono(E, aviso) {
  let texto = aviso.texto || "";
  if (aviso.tipo === "audio") {
    try { texto = ambiente().ELEVENLABS_API_KEY ? await transcreverLink(aviso.audioUrl, aviso.audioTipo) : ""; } catch (e) { console.error("transcrição do dono:", e.message); texto = ""; }
    if (!texto) {
      E.N.mensagemAoDono("Não consegui ouvir o seu áudio. Manda por escrito? (Para eu entender áudio, a voz da ElevenLabs precisa estar configurada.)");
      return null;
    }
  }
  if (!texto.trim()) return null;
  const recentes = [...E.S.contatos].sort((a, b) => String(b.atualizadoEm).localeCompare(String(a.atualizadoEm))).slice(0, 30).map((c) => c.id);
  await carregarConversas(E, [...new Set([...E.S.aprovacoes.filter((a) => a.status === "pendente").map((a) => a.contatoId), ...recentes])]);
  E.S.donoZap.push({ id: uid("z"), de: "dono", texto: aviso.tipo === "audio" ? `🎤 ${texto}` : texto, em: agoraISO() });
  E.sujos.add("donoZap");
  let r;
  try { r = await E.N.assistenteDono(texto); } catch (e) {
    console.error("assistente do dono:", e);
    const motivo = /401|authentication/i.test(e.message) ? "a chave da Anthropic foi recusada" : /429|rate/i.test(e.message) ? "a IA está sobrecarregada" : /credit|billing|402/i.test(e.message) ? "acabaram os créditos da Anthropic" : "deu um erro na IA";
    r = { resposta: `Não consegui fazer agora (${motivo}). Tenta de novo em instantes?`, seguir: [], acionar: [], enviar: [] };
  }
  if (r.resposta) E.N.mensagemAoDono(r.resposta);
  return r;
}

/** O dono ditou uma mensagem palavra por palavra: vai para o cliente e fica na conversa como dele. */
async function enviarDitado(contatoId, texto) {
  const E = await carregar([contatoId]);
  const c = E.N.contato(contatoId);
  if (!c || !telefoneDe(c)) return;
  const r = await enviarTexto(telefoneDe(c), texto, Math.min(6, 1 + Math.round(texto.length / 50)));
  E.N.adicionarMensagem(c.id, "dono", texto, { zapId: r.id });
  await salvar(E);
}

export async function receberAviso(aviso, { esperaMs, soRegistrar = false } = {}) {
  const chaveTel = `tel:${chaveNumero(aviso.telefone) || aviso.lid}`;
  let travou = false;
  for (let i = 0; i < 10 && !(travou = await banco.travar(chaveTel, 30)); i++) await pausa(1000);
  let E;
  let r = {};
  try {
    E = await carregar([]);
    r = await registrarAviso(E, aviso, { soRegistrar });
    if (r.saudar) {
      // Primeira conversa (ou dias sem falar): o menu sai quando o cliente parar de digitar.
      E.N.conversa(r.contatoId).saudacaoPendente = true;
      E.sujos.add(`conv:${r.contatoId}`);
    }
  } finally {
    if (E) {
      await avisarDono(E);
      await salvar(E).catch((e) => console.error("salvar:", e.message));
    }
    if (travou) await banco.soltar(chaveTel).catch(() => {});
  }
  if (r.dono) {
    for (const { contatoId, texto } of r.dono.enviar || []) await enviarDitado(contatoId, texto).catch((e) => console.error("ditado:", e.message));
    for (const id of r.dono.seguir || []) await processarContato(id, { forcar: true });
    for (const id of r.dono.acionar || []) await processarContato(id, { forcar: true, enviar: true });
    return;
  }
  if (!r.mensagemId) return;
  try { return await responderCliente(E, aviso, r, esperaMs); } finally { await etiquetarSePreciso(r.contatoId); }
}

/** Etiqueta de contexto (compra, fornecedor...) depois de atender, sem atrasar a resposta. */
async function etiquetarSePreciso(contatoId) {
  if (!ambiente().ANTHROPIC_API_KEY) return;
  if (!(await banco.travar(`etiqueta:${contatoId}`, 120).catch(() => false))) return;
  try {
    const E = await carregar([contatoId]);
    if (!E.N.precisaEtiqueta(E.N.contato(contatoId))) return;
    if (await E.N.etiquetarContatos([contatoId])) await salvar(E);
  } catch (e) { console.error("etiqueta:", e.message); } finally { await banco.soltar(`etiqueta:${contatoId}`).catch(() => {}); }
}

async function responderCliente(E, aviso, r, esperaMs) {
  // Espera o cliente terminar de digitar: se chegar outra mensagem, quem responde é a rodada dela.
  await pausa(esperaMs ?? Math.max(5, Number(E.S.config.ia.espera) || 0) * 1000);
  await esperarClienteParar(aviso.telefone); // "digitando..." ou "gravando áudio...": nunca interromper
  const conv = (await banco.ler([`conv:${r.contatoId}`])).get(`conv:${r.contatoId}`);
  const ultima = (conv?.mensagens || []).filter((m) => m.de === "cliente").at(-1);
  if (ultima && ultima.id !== r.mensagemId) return;
  if (conv?.saudacaoPendente) {
    // O menu só sai quando o cliente mandou só cumprimento ("oi", "bom dia"): aí a IA espera ele escolher.
    // Se ele já disse o que quer, o menu fica de fora e a IA responde direto (menu no meio da conversa parece robô).
    const novas = (conv.mensagens || []).filter((m) => m.de === "cliente" && !m.naIA && !m.historico);
    const soOi = novas.length && novas.every((m) => m.tipo !== "audio" && soCumprimento(m.texto));
    if (soOi) { if (await enviarSaudacao(r.contatoId)) return; } else await cancelarSaudacao(r.contatoId);
  }
  return processarContato(r.contatoId);
}

/** O cliente já disse o que quer: o menu pendente não sai. */
async function cancelarSaudacao(contatoId) {
  const E = await carregar([contatoId]);
  const conv = E.N.conversa(contatoId);
  if (!conv.saudacaoPendente) return;
  conv.saudacaoPendente = false;
  E.sujos.add(`conv:${contatoId}`);
  await salvar(E).catch((e) => console.error("salvar:", e.message));
}
/** Manda o menu de boas-vindas que ficou esperando o cliente parar de digitar. */
async function enviarSaudacao(contatoId) {
  const E = await carregar([contatoId]);
  const conv = E.N.conversa(contatoId);
  if (!conv.saudacaoPendente) return false;
  conv.saudacaoPendente = false;
  E.sujos.add(`conv:${contatoId}`);
  try {
    await entregar(E, E.N.contato(contatoId), E.N.textoSaudacao(), { saudacao: true });
    E.N.anotarSaudacao(contatoId);
    return true;
  } catch (e) {
    console.error("saudação:", e.message);
    return false;
  } finally {
    await salvar(E).catch((e) => console.error("salvar:", e.message));
  }
}

/** Registra o aviso no CRM. Devolve o que fazer depois: { dono } (mensagem do dono) ou { contatoId, mensagemId }. */
async function registrarAviso(E, aviso, { soRegistrar = false } = {}) {
  {
    const dono = E.S.config.dono.whatsapp;
    // Só informação (sem IA, sem menu, sem pausa): mensagem antiga, histórico sincronizado, ou que
    // chegou antes da hora em que a IA foi ligada.
    const corte = E.S.config.atendimento?.ativoDesde;
    const info = soRegistrar || Boolean(corte && aviso.em < corte);
    if (aviso.deMim) {
      // Eco do que o próprio servidor mandou (a IA, um aviso ao dono, uma mensagem do CRM): ignora.
      if (await banco.foiSaida(aviso.telefone, aviso.tipo === "audio" ? "[áudio]" : aviso.texto).catch(() => false)) return {};
      // Do número da loja para o WhatsApp pessoal do dono: não é conversa com cliente.
      if (dono && mesmoNumero(aviso.telefone, dono)) return {};
    }
    const ehDono = (!aviso.deMim && dono && mesmoNumero(aviso.telefone, dono)) || (aviso.deMim && aviso.conectado && mesmoNumero(aviso.telefone, aviso.conectado));
    if (ehDono) return info ? {} : { dono: await mensagemDoDono(E, aviso) }; // "sim" antigo nunca aprova nada
    let c = E.S.contatos.find((x) => (x.zap && x.zap === aviso.telefone) || mesmoNumero(x.telefone, aviso.telefone) || (aviso.lid && x.lid === aviso.lid));
    const criado = !c;
    if (!c) {
      c = E.N.novoContato({ nome: aviso.deMim ? "" : aviso.nome, telefone: /@/.test(aviso.telefone) ? "" : aviso.telefone, zap: aviso.telefone, lid: aviso.lid, origem: info ? "whatsapp-historico" : "whatsapp" });
    } else {
      if (!c.zap) { c.zap = aviso.telefone; E.sujos.add("contatos"); }
      if (aviso.lid && !c.lid) { c.lid = aviso.lid; E.sujos.add("contatos"); }
    }
    await carregarConversas(E, [c.id]);
    const conv = E.N.conversa(c.id);
    if (aviso.id && conv.mensagens.some((m) => m.zapId === aviso.id)) return {}; // aviso repetido

    if (info) {
      // Só registro: a mensagem entra na conversa com a hora original, sem resposta e sem contar como não lida.
      const de = aviso.deMim ? "dono" : "cliente";
      const texto = aviso.texto || (aviso.tipo === "audio" ? "[áudio]" : "");
      const antes = c.naoLidas || 0;
      E.N.adicionarMensagem(c.id, de, texto, { zapId: aviso.id, em: aviso.em, historico: true, ...(aviso.tipo === "audio" ? { tipo: "audio", audio: aviso.audioUrl } : {}) });
      c.naoLidas = antes;
      if (!c.nome && !aviso.deMim && aviso.nome) c.nome = aviso.nome;
      E.sujos.add("contatos");
      return {};
    }

    if (aviso.deMim) {
      // O dono respondeu pelo celular: entra na conversa, a IA aprende e fica quieta aqui por algumas horas.
      const texto = aviso.texto || "[áudio]";
      E.N.adicionarMensagem(c.id, "dono", texto, { zapId: aviso.id, ...(aviso.tipo === "audio" ? { tipo: "audio", audio: aviso.audioUrl } : {}) });
      if (conv.rascunho) {
        conv.notas.push("O dono ignorou a sua última sugestão: ela NÃO foi enviada ao cliente.");
        conv.rascunho = ""; conv.rascunhoOriginal = ""; conv.rascunhoFollowup = 0;
      }
      conv.notas.push(`O dono respondeu pessoalmente ao cliente pelo celular: "${texto}"`);
      conv.notas = conv.notas.slice(-30);
      if (aviso.tipo === "texto") guardarPar(E, c.id, texto);
      const horas = Number(E.S.config.atendimento.pausaAoAssumirHoras) || 3;
      c.pausadoAte = new Date(Date.now() + horas * 3600e3).toISOString();
      c.precisaDono = "";
      E.sujos.add("contatos");
      return {};
    }

    let texto = aviso.texto;
    const extra = { zapId: aviso.id };
    if (aviso.tipo === "audio") {
      extra.tipo = "audio";
      extra.audio = aviso.audioUrl;
      try { texto = ambiente().ELEVENLABS_API_KEY ? await transcreverLink(aviso.audioUrl, aviso.audioTipo) : ""; } catch (e) { console.error("transcrição:", e.message); }
      if (!texto) texto = "(áudio que não consegui transcrever: peça para o cliente escrever, com jeito)";
    }
    if (!c.nome && aviso.nome) c.nome = aviso.nome;
    if (aviso.tipo === "texto" && ehRespostaAutomatica(texto)) {
      // Resposta automática de outro WhatsApp (ausência, robô): só registro, sem menu e sem IA.
      E.N.adicionarMensagem(c.id, "cliente", texto, { ...extra, automatica: true, naIA: true });
      if (criado) c.naoLidas = 0;
      E.N.evento(c.id, "🤖 Resposta automática de outro WhatsApp: a IA não responde.");
      E.sujos.add("contatos");
      return {};
    }
    // Começo de conversa nova (contato novo ou 3+ dias sem falar): é quando um anúncio traz a pessoa de volta.
    const ultimaReal = conv.mensagens.filter((m) => m.de === "cliente" || m.de === "ia" || m.de === "dono").at(-1);
    const conversaNova = criado || !ultimaReal || Date.now() - new Date(ultimaReal.em) > 3 * 864e5;
    if (!aviso.deMim) E.N.detectarAnuncio(c.id, texto, aviso.anuncio);
    const saudar = E.N.precisaSaudacao(c.id);
    const mensagemId = E.N.adicionarMensagem(c.id, "cliente", texto, extra).id;
    if (conversaNova && !E.N.iaPodeAtender(c) && E.S.config.atendimento?.quemAtende === "anuncio" && E.S.config.anuncio?.detectarIA !== false && ambiente().ANTHROPIC_API_KEY && c.modo !== "manual" && !["fornecedor", "pessoal"].includes(c.categoria)) {
      // Sem mensagem pronta de anúncio: a IA lê a mensagem e diz se veio de tráfego pago (aí ela já atende).
      await E.N.origemPorIA(c.id).catch((e) => console.error("origem:", e.message));
    }
    if (criado && !E.N.iaPodeAtender(c) && !c.avisoRegra) {
      // Cliente novo fora da regra (ex.: não veio de anúncio): a IA não responde, o dono é avisado.
      c.avisoRegra = true;
      c.precisaDono = "Cliente novo fora da regra da IA: responda você ou libere a IA";
      E.sujos.add("contatos");
      const nome = E.N.nomeCli(c);
      // Nome sem letras (".", só emoji): o dono libera pelo final do telefone.
      const fim = soDigitos(c.telefone || c.zap).slice(-4);
      const comoLiberar = /\p{L}{2}/u.test(c.nome || "") ? c.nome : fim ? `final ${fim}` : "esse cliente";
      E.N.mensagemAoDono(`📥 *Cliente novo:* ${nome}${c.telefone ? ` (+${c.telefone})` : ""}\n"${String(texto).slice(0, 200)}"\n\nNão veio de anúncio, então a IA não respondeu. Para a IA atender, me responda: *libera ${comoLiberar}*. Ou responda você pelo celular.`);
    }
    return { contatoId: c.id, mensagemId, saudar, soCumprimento: aviso.tipo === "texto" && soCumprimento(texto) };
  }
}

// ---------------------------------------------------------------- rotina: follow-ups e perdidos
export async function rotina({ limite = 3, agora = new Date() } = {}) {
  const E = await carregar([]);
  const f = E.S.config.followup;
  if (f.agente !== false) {
    // Agente de follow-up (3x por dia): substitui a sequência antiga de follow-ups.
    const agente = await agenteFollowup(E, agora).catch((e) => ({ erro: e.message }));
    const inspecao = await inspecaoAutomatica().catch((e) => ({ erro: e.message }));
    const etiquetas = await etiquetarAtrasadas().catch((e) => ({ erro: e.message }));
    const releitura = await releituraAutomatica({ agora }).catch((e) => ({ erro: e.message }));
    const agendadas = await reativacoesAgendadas({ agora }).catch((e) => ({ erro: e.message }));
    const separador = await separadorDiario(agora).catch((e) => ({ erro: e.message }));
    return { agente, feitos: agente?.feitos || [], inspecao, etiquetas, releitura, agendadas, separador };
  }
  const candidatos = E.S.contatos
    .filter((c) => !c.teste && (c.zap || c.telefone) && f.ativo && f.estagios.includes(c.estagio) && !c.fu?.pausado)
    .sort((a, b) => String(a.atualizadoEm).localeCompare(String(b.atualizadoEm)))
    .slice(0, 40);
  await carregarConversas(E, candidatos.map((c) => c.id));
  // (agora vem do parâmetro)
  const devidos = [];
  for (const c of candidatos) {
    const e = E.N.estadoFollowup(c, agora);
    if (e.situacao === "esgotado" && e.perderEm && e.perderEm <= agora && c.estagio !== "perdido") E.N.marcarPerdido(c, e);
    else if (e.situacao === "devido" && E.N.modoEfetivo(c, agora) !== "manual") devidos.push(c.id);
  }
  await salvar(E);
  const feitos = [];
  for (const id of devidos.slice(0, limite)) feitos.push({ id, ...(await processarContato(id, { followup: true })) });
  const inspecao = await inspecaoAutomatica().catch((e) => ({ erro: e.message }));
  const etiquetas = await etiquetarAtrasadas().catch((e) => ({ erro: e.message }));
  const releitura = await releituraAutomatica({ agora }).catch((e) => ({ erro: e.message }));
  const agendadas = await reativacoesAgendadas({ agora }).catch((e) => ({ erro: e.message }));
  return { candidatos: candidatos.length, devidos: devidos.length, feitos, inspecao, etiquetas, releitura, agendadas };
}


// ---------------------------------------------------------------- time comercial (/time)
/** Os agentes do prédio: quem é quem, em que andar e o que faz. */
export const TIME_AGENTES = [
  { id: "marketing", nome: "Nina", cargo: "Marketing", andar: 6, cor: "#22d3ee", faz: "Todo dia monta a pauta de conteúdo: ideias, stories e reels, a partir do que as lojas estão fazendo hoje, das datas comerciais e do que os clientes pediram no WhatsApp." },
  { id: "gerente", nome: "Rafa", cargo: "Gerência", andar: 5, cor: "#f472b6", faz: "Relê as últimas 20 conversas a cada 2 h e realoca os contatos no funil." },
  { id: "followup", nome: "Duda", cargo: "Follow-up", andar: 4, cor: "#c084fc", faz: "Retoma quem parou de responder (24 h, 3 dias e 7 dias), relendo onde a negociação parou. Quem responder ao follow-up, a IA atende sozinha." },
  { id: "estrategista", nome: "Max", cargo: "Estratégia comercial", andar: 3, cor: "#ff7a45", faz: "Quando o cliente acha caro, lê a conversa e entrega os melhores motivos para ele comprar." },
  { id: "separador", nome: "Lia", cargo: "Vendas fechadas", andar: 2, cor: "#3ddc84", faz: "Relê os últimos 10 dias, separa quem fechou e deixa pronto para o pós-venda no Follow-up." },
  { id: "etiquetador", nome: "Téo", cargo: "Etiquetas", andar: 1, cor: "#5ab0ff", faz: "Lê as conversas não lidas do WhatsApp e etiqueta cada uma pelo que o cliente está pedindo." },
  { id: "atendente", nome: "Bia", cargo: "Atendimento", andar: 0, cor: "#ffd60a", faz: "Responde os clientes no WhatsApp (Z-API), 24 h, em no máximo 3 a 4 linhas." },
];
function logTime(E, agente, texto) {
  const t = E.S.config.time || {};
  t.log = [...(t.log || []), { em: agoraISO(), agente, texto: String(texto).slice(0, 200) }].slice(-40);
  E.S.config.time = t;
  E.sujos.add("config");
}
async function marcarRodando(agente, ligado) {
  const E = await carregar([]);
  const t = E.S.config.time || {};
  t.rodando = { ...(t.rodando || {}), [agente]: ligado ? agoraISO() : null };
  E.S.config.time = t;
  E.sujos.add("config");
  await salvar(E);
}
/** O que cada agente está fazendo e fez hoje (para a página /time). */
export async function statusTime({ agora = new Date() } = {}) {
  const E = await carregar([]);
  const S = E.S;
  const hoje = dataLocalISO(agora);
  const doDia = (iso) => Boolean(iso) && dataLocalISO(new Date(iso)) === hoje;
  const recentes = [...S.contatos].filter((c) => !c.teste).sort((a, b) => String(b.atualizadoEm || "").localeCompare(String(a.atualizadoEm || ""))).slice(0, 60).map((c) => c.id);
  await carregarConversas(E, recentes);
  const nome = (id) => E.N.nomeCli(E.N.contato(id));
  let respostas = 0, followups = 0, ultResp = null, ultFU = null;
  for (const id of recentes) for (const m of S.conv[id]?.mensagens || []) {
    if (m.de !== "ia" || !doDia(m.em)) continue;
    if (m.followup) { followups++; if (!ultFU || m.em > ultFU.em) ultFU = { em: m.em, texto: `${nome(id)}: "${String(m.texto || "").slice(0, 90)}"` }; }
    else { respostas++; if (!ultResp || m.em > ultResp.em) ultResp = { em: m.em, texto: `${nome(id)}: "${String(m.texto || "").slice(0, 90)}"` }; }
  }
  const t = S.config.time || {};
  const ultLog = (ag) => [...(t.log || [])].reverse().find((l) => l.agente === ag) || null;
  const estr = S.contatos.filter((c) => c.estrategia?.em).sort((a, b) => b.estrategia.em.localeCompare(a.estrategia.em));
  const fech = S.contatos.filter((c) => c.fechadoPorIA?.em && agora - new Date(c.fechadoPorIA.em) < 10 * 864e5).sort((a, b) => b.fechadoPorIA.em.localeCompare(a.fechadoPorIA.em));
  const naoLidas = S.contatos.filter((c) => !c.teste && (c.naoLidas > 0 || !c.categoria)).length;
  const rodando = (ag) => Boolean(t.rodando?.[ag] && agora - new Date(t.rodando[ag]) < 10 * 60e3);
  const dados = {
    atendente: { numero: respostas, rotulo: "respostas hoje", ultima: ultResp, trabalhando: Boolean(ultResp && agora - new Date(ultResp.em) < 3 * 60e3) },
    etiquetador: { numero: S.contatos.filter((c) => doDia(c.categoriaEm)).length, rotulo: "etiquetadas hoje", extra: `${naoLidas} sem ler ou sem etiqueta`, ultima: ultLog("etiquetador"), acao: "etiquetar", botao: "Ler não lidas e etiquetar" },
    separador: { numero: fech.length, rotulo: "vendas achadas (10 dias)", ultima: fech[0] ? { em: fech[0].fechadoPorIA.em, texto: `${E.N.nomeCli(fech[0])}: ${fech[0].fechadoPorIA.motivo}` } : ultLog("separador"), acao: "separar", botao: "Separar vendas dos últimos 10 dias" },
    estrategista: { numero: estr.filter((c) => doDia(c.estrategia.em)).length, rotulo: "objeções de preço hoje", ultima: estr[0] ? { em: estr[0].estrategia.em, texto: `${E.N.nomeCli(estr[0])}: ${estr[0].estrategia.motivos[0]}` } : null, desligado: t.estrategista === false },
    followup: { numero: followups, rotulo: "follow-ups hoje", ultima: ultLog("followup") && (!ultFU || ultLog("followup").em > ultFU.em) ? ultLog("followup") : ultFU, parado: Boolean(S.config.followup?.parado), desligado: S.config.followup?.agente === false, acao: "followup", botao: "Fazer follow-ups agora" },
    marketing: { numero: t.marketingHoje?.data === hoje ? t.marketingHoje.n : 0, rotulo: "conteúdos prontos hoje", extra: (S.config.marketing?.contas || []).length ? `${S.config.marketing.contas.length} loja(s) de referência` : "sem lojas de referência", ultima: ultLog("marketing") || (t.marketingHoje ? { em: t.marketingHoje.em, texto: t.marketingHoje.estrategia } : null), estrategia: t.marketingHoje?.data === hoje ? t.marketingHoje.estrategia : "", acao: "marketing", botao: "Gerar pauta do dia" },
    gerente: { numero: S.contatos.filter((c) => doDia(c.relidoEm)).length, rotulo: "contatos relidos hoje", ultima: S.config.releitura?.ultimaEm ? { em: S.config.releitura.ultimaEm, texto: S.config.releitura.resumo || "releitura feita" } : null, acao: "reler", botao: "Reler tudo agora" },
  };
  return {
    marca: S.config.marca.nome,
    agora: agora.toISOString(),
    agentes: TIME_AGENTES.map((a) => ({ ...a, ...dados[a.id], trabalhando: Boolean(dados[a.id].trabalhando) || rodando(a.id) })),
    log: [...(t.log || [])].reverse().slice(0, 15),
  };
}
/** Uma ação pedida na página /time (roda no servidor, com a mesma IA e a mesma Z-API do CRM). */
export async function acaoTime(acao, { agora = new Date() } = {}) {
  const agente = { etiquetar: "etiquetador", separar: "separador", reler: "gerente", followup: "followup", marketing: "marketing" }[acao];
  if (!agente) throw new Error("Ação desconhecida.");
  if (!(await banco.travar(`time:${acao}`, 900))) return { ocupado: true };
  await marcarRodando(agente, true);
  try {
    if (acao === "marketing") return await gerarMarketing(agora);
    if (acao === "reler") {
      const r = await releituraAutomatica({ agora, forcar: true });
      const E = await carregar([]);
      logTime(E, agente, r ? `Reli ${r.relidas} conversas e realoquei ${r.mudancas.length} contato(s).` : "Releitura desligada ou sem chave da IA.");
      await salvar(E);
      return r;
    }
    const E = await carregar([]);
    if (acao === "followup") {
      // A Duda faz agora os follow-ups que estão na hora; quem responder, a IA atende sozinha (só essas conversas).
      if (E.S.config.followup?.parado) { logTime(E, agente, "Os follow-ups estão parados: toque em Retomar para eu trabalhar."); await salvar(E); return { parado: true }; }
      const abre = E.N.naJanela(agora);
      if (abre - agora > 60e3) { logTime(E, agente, `Agora é fora do horário de follow-up: eu mando a partir das ${E.S.config.followup.horaInicio} h.`); await salvar(E); return { fora: true }; }
      const recentes = E.S.contatos.filter((c) => !c.teste && new Date(c.atualizadoEm || 0) > new Date(agora.getTime() - 40 * 864e5)).map((c) => c.id);
      await carregarConversas(E, recentes);
      const devidas = E.N.campanhasDevidas(agora);
      await salvar(E);
      const feitos = [];
      for (const item of devidas.slice(0, 15)) feitos.push({ id: item.id, ...(await processarContato(item.id, { campanha: item, enviar: true }).catch((e) => ({ erro: e.message }))) });
      const E2 = await carregar([]);
      const ok = feitos.filter((f) => f.texto);
      logTime(E2, agente, ok.length ? `Mandei ${ok.length} follow-up(s) agora (${ok.slice(0, 3).map((f) => E2.N.nomeCli(E2.N.contato(f.id))).join(", ")}${ok.length > 3 ? "…" : ""}). Quem responder, eu atendo sozinha.` : "Ninguém está na hora de follow-up agora.");
      await salvar(E2);
      return { feitos };
    }
    if (acao === "etiquetar") {
      const ids = E.S.contatos.filter((c) => !c.teste && (c.naoLidas > 0 || !c.categoria || E.N.precisaEtiqueta(c))).sort((a, b) => String(b.atualizadoEm || "").localeCompare(String(a.atualizadoEm || ""))).slice(0, 60).map((c) => c.id);
      await carregarConversas(E, ids);
      let feitas = 0;
      for (let i = 0; i < ids.length; i += 12) feitas += await E.N.etiquetarContatos(ids.slice(i, i + 12));
      const mud = ids.length ? await E.N.relerConversas(ids.slice(0, 20)) : [];
      logTime(E, agente, `Li ${ids.length} conversa(s) não lidas ou sem etiqueta: ${feitas} etiquetada(s), ${mud.length} realocada(s) no funil.`);
      await salvar(E);
      return { lidas: ids.length, etiquetadas: feitas, realocadas: mud.length };
    }
    // separar: relê os últimos 10 dias
    const limite = agora.getTime() - 10 * 864e5;
    const ids = E.S.contatos.filter((c) => !c.teste && new Date(c.atualizadoEm || 0).getTime() >= limite).map((c) => c.id);
    await carregarConversas(E, ids);
    const r = await E.N.separarVendasFechadas(10);
    E.S.config.time = { ...(E.S.config.time || {}), separadorDia: dataLocalISO(agora) };
    logTime(E, agente, `Reli ${r.relidas} conversa(s) dos últimos 10 dias: ${r.achados.length} venda(s) fechada(s)${r.achados.length ? ` (${r.achados.slice(0, 3).map((x) => x.nome).join(", ")}${r.achados.length > 3 ? "…" : ""})` : ""}. Estão no pós-venda do Follow-up.`);
    await salvar(E);
    return r;
  } finally {
    await marcarRodando(agente, false).catch(() => {});
    await banco.soltar(`time:${acao}`).catch(() => {});
  }
}
/** Liga/desliga pela página /time: parar ou retomar os follow-ups, estrategista ligado ou não. */
export async function configTime(acao, valor) {
  const E = await carregar([]);
  if (acao === "parar-fu" || acao === "retomar-fu") {
    E.S.config.followup = { ...E.S.config.followup, parado: acao === "parar-fu" };
    logTime(E, "followup", acao === "parar-fu" ? "Follow-ups PARADOS pelo dono." : "Follow-ups retomados pelo dono.");
  }
  if (acao === "mkt-contas") {
    const contas = [...new Set((Array.isArray(valor) ? valor : String(valor || "").split(/[\s,;]+/)).map((c) => String(c).replace(/^@/, "").replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/\/.*$/, "").trim().toLowerCase()).filter((c) => /^[a-z0-9._]{2,30}$/.test(c)))].slice(0, 8);
    E.S.config.marketing = { ...(E.S.config.marketing || {}), contas };
    logTime(E, "marketing", contas.length ? `Lojas de referência: ${contas.map((c) => `@${c}`).join(", ")}.` : "Sem lojas de referência.");
  }
  if (acao === "estrategista") {
    E.S.config.time = { ...(E.S.config.time || {}), estrategista: Boolean(valor) };
    logTime(E, "estrategista", valor ? "Estratégia comercial ligada." : "Estratégia comercial desligada.");
  }
  E.sujos.add("config");
  await salvar(E);
  return { ok: true };
}

// ---------------------------------------------------------------- disparo de oferta (botão no Follow-up)
// O dono escreve a oferta (de Natal ou qualquer outra) e escolhe para quem. A IA relê cada conversa e
// manda a oferta personalizada, uma por vez, com 25 a 45 s entre as mensagens (menos risco de bloqueio
// no WhatsApp), só no horário de follow-up. Cada chamada do servidor manda umas 5 e chama a próxima.
const CHAVE_DISPARO = "disparo";
async function lerDisparo() { return (await banco.ler([CHAVE_DISPARO])).get(CHAVE_DISPARO) || null; }
async function gravarDisparo(novo, antigo) { await banco.gravar(new Map([[CHAVE_DISPARO, novo]]), new Map([[CHAVE_DISPARO, antigo]])); }
/** Manda a oferta para um cliente: abertura curta da IA + a oferta do dono, exatamente como ele escreveu. */
async function enviarOferta(contatoId, d) {
  let travou = false;
  for (let i = 0; i < 10 && !(travou = await banco.travar(contatoId)); i++) await pausa(3000);
  if (!travou) return { ocupado: true };
  let E;
  try {
    E = await carregar([contatoId]);
    const c = E.N.contato(contatoId);
    if (!c) return { erro: "contato não encontrado" };
    if (!telefoneDe(c)) return { erro: "contato sem número de WhatsApp" };
    let abertura = "";
    try { abertura = await E.N.aberturaOferta(contatoId, d.oferta); } catch (e) { console.error("abertura da oferta:", e.message); }
    const texto = `${abertura || E.N.aberturaPadrao(c)}\n\n${d.oferta}`.replace(/\n\s*---+\s*\n/g, "\n\n");
    await entregar(E, c, texto, { followup: "oferta" });
    E.N.marcarOferta(c, d); // só depois que saiu: se o WhatsApp recusar, ele pode receber na nova tentativa
    return { texto, abertura: Boolean(abertura) };
  } catch (e) {
    return { erro: e.message };
  } finally {
    if (E) await salvar(E).catch((e) => console.error("salvar:", e.message));
    await banco.soltar(contatoId).catch(() => {});
  }
}
const resumoDisparo = (d) => d && {
  id: d.id, oferta: d.oferta, editadoEm: d.editadoEm || null, enviadosAntesDaEdicao: d.edicoes ? d.enviados.filter((e) => (e.edicao || 0) < d.edicoes).length : null, publico: d.publico, iaResponde: d.iaResponde, status: d.status, criadoEm: d.criadoEm, aviso: d.aviso || "",
  total: d.total, enviados: d.enviados.length, falhas: d.falhas.length, pulados: d.pulados.length, faltam: d.fila.length,
  ultimos: d.enviados.slice(-8).reverse(), batidaEm: d.batidaEm || null, concluidoEm: d.concluidoEm || null,
  ultimasFalhas: d.falhas.slice(-6).reverse().map((f) => ({ id: f.id, nome: f.nome, em: f.em, erro: f.erro })),
};
/** Prévia: quantos e quem receberia. */
export async function previaDisparo({ publico = "todos", limite = 100 } = {}) {
  const E = await carregar([]);
  const lista = E.N.candidatosOferta(new Date(), { publico, limite });
  return { total: lista.length, nomes: lista.map((c) => ({ id: c.id, nome: E.N.nomeCli(c), interesse: c.interesse || "", comprou: Boolean(E.N.dataDaCompra(c) || ["fechado", "posvenda"].includes(c.estagio)) })) };
}
export async function statusDisparo() { return { disparo: resumoDisparo(await lerDisparo()) }; }
export async function iniciarDisparo({ oferta, publico = "todos", limite = 100, iaResponde = true } = {}) {
  oferta = String(oferta || "").replace(/\r\n/g, "\n").trim().slice(0, 2500);
  if (oferta.length < 10) throw new Error("Escreva a oferta (o que é, o preço e até quando vale).");
  const atual = await lerDisparo();
  if (atual && ["rodando", "pausado"].includes(atual.status)) throw new Error("Já tem um disparo em andamento: pause, cancele ou espere terminar.");
  const E = await carregar([]);
  const id = uid("of");
  const lista = E.N.candidatosOferta(new Date(), { publico, limite, campanhaId: id });
  if (!lista.length) throw new Error("Nenhum cliente nesse público agora.");
  const novo = { id, oferta, publico, iaResponde: Boolean(iaResponde), status: "rodando", criadoEm: agoraISO(), total: lista.length, fila: lista.map((c) => c.id), adiados: [], enviados: [], falhas: [], pulados: [] };
  await gravarDisparo(novo, atual);
  logTime(E, "followup", `Disparo de oferta começou para ${lista.length} cliente(s): "${oferta.slice(0, 80)}".`);
  E.N.registrar(`Disparo de oferta para ${lista.length} cliente(s): ${oferta.slice(0, 120)}`);
  await salvar(E);
  return resumoDisparo(novo);
}
export async function controlarDisparo(acao, { oferta } = {}) {
  const d = await lerDisparo();
  if (!d) throw new Error("Nenhum disparo.");
  const novo = { ...d };
  if (acao === "editar") {
    // Muda a mensagem no meio do disparo: vale para as próximas; as que já saíram ficam como estão.
    if (!["rodando", "pausado"].includes(d.status)) throw new Error("Esse disparo já terminou: comece um novo com a mensagem nova.");
    const texto = String(oferta || "").replace(/\r\n/g, "\n").trim().slice(0, 2500);
    if (texto.length < 10) throw new Error("Escreva a oferta (o que é, o preço e até quando vale).");
    if (texto === d.oferta) return resumoDisparo(d);
    novo.oferta = texto;
    novo.editadoEm = agoraISO();
    novo.edicoes = (d.edicoes || 0) + 1;
  }
  else if (acao === "pausar" && d.status === "rodando") novo.status = "pausado";
  else if (acao === "retomar" && d.status === "pausado") novo.status = "rodando";
  else if (acao === "cancelar" && ["rodando", "pausado"].includes(d.status)) { novo.status = "cancelado"; novo.concluidoEm = agoraISO(); }
  else if (acao === "refazer" && d.falhas.length) {
    // Tenta de novo quem falhou (volta para o fim da fila; o disparo volta a rodar).
    novo.fila = [...d.fila, ...d.falhas.map((f) => f.id).filter((id) => !d.fila.includes(id))];
    novo.falhas = [];
    novo.status = "rodando"; novo.concluidoEm = null; novo.aviso = "";
  }
  else return resumoDisparo(d);
  await gravarDisparo(novo, d);
  const E = await carregar([]);
  logTime(E, "followup", { editar: `Mensagem do disparo editada pelo dono (vale para as próximas ${d.fila.length}).`, refazer: `Disparo: tentando de novo ${d.falhas.length} que falharam.`, pausar: "Disparo de oferta PAUSADO pelo dono.", retomar: "Disparo de oferta retomado.", cancelar: `Disparo de oferta cancelado (${d.enviados.length} enviados).` }[acao]);
  await salvar(E);
  return resumoDisparo(novo);
}
/** Precisa de alguém trabalhando nele? (rodando, dentro do horário, sem batida recente) */
export async function disparoDevido(agora = new Date()) {
  const d = await lerDisparo();
  if (!d || d.status !== "rodando" || !d.fila.length) return false;
  return !d.batidaEm || agora - new Date(d.batidaEm) > 6 * 60e3;
}
/** Manda a próxima leva (até ~230 s). Devolve { continuar } para a chamada seguinte. */
export async function processarDisparo({ agora = new Date(), tempoMs = 230e3, intervalo = [25e3, 45e3] } = {}) {
  if (!(await banco.travar("disparo", 300))) return { ocupado: true };
  const inicio = Date.now();
  try {
    let E = await carregar([]);
    let d = await lerDisparo();
    if (!d || d.status !== "rodando") return { continuar: false };
    if (E.S.config.followup?.parado) {
      const novo = { ...d, aviso: "Follow-ups parados: o disparo espera você tocar em Retomar follow-ups.", batidaEm: agoraISO() };
      await gravarDisparo(novo, d);
      return { continuar: false };
    }
    const abre = E.N.naJanela(agora);
    if (abre - agora > 60e3) {
      const novo = { ...d, aviso: `Fora do horário de follow-up: continua a partir das ${E.S.config.followup.horaInicio} h.`, batidaEm: null };
      await gravarDisparo(novo, d);
      return { continuar: false };
    }
    let mandou = 0;
    while (Date.now() - inicio < tempoMs - 40e3) {
      d = await lerDisparo();
      if (!d || d.status !== "rodando" || !d.fila.length) break;
      const [id, ...resto] = d.fila;
      E = await carregar([]);
      const c = E.N.contato(id);
      let item = null;
      // Ainda vale? (o cliente pode ter virado "só eu respondo" ou estar conversando agora)
      const ainda = c && E.N.candidatosOferta(new Date(), { publico: "todos", limite: 999, campanhaId: d.id }).some((x) => x.id === id);
      if (!ainda) {
        const conversando = c && Date.now() - new Date(c.atualizadoEm || 0) < 2 * 3600e3 && !(d.adiados || []).includes(id) && c.ofertaEm?.id !== d.id;
        const novo = conversando ? { ...d, fila: [...resto, id], adiados: [...(d.adiados || []), id], batidaEm: agoraISO() } : { ...d, fila: resto, pulados: [...d.pulados, { id, nome: c ? E.N.nomeCli(c) : id }], batidaEm: agoraISO() };
        await gravarDisparo(novo, d);
        continue;
      }
      const r = await enviarOferta(id, d).catch((e) => ({ erro: e.message }));
      const d2 = await lerDisparo();
      item = { id, nome: E.N.nomeCli(c), em: agoraISO(), texto: String(r.texto || "").slice(0, 300), edicao: d.edicoes || 0 };
      const novo = { ...d2, fila: d2.fila.filter((x) => x !== id), batidaEm: agoraISO(), aviso: "" };
      if (r.texto) novo.enviados = [...d2.enviados, item];
      else if (r.ocupado) novo.fila = [...novo.fila, id]; // alguém atendendo agora: tenta no fim
      else novo.falhas = [...d2.falhas, { ...item, erro: r.erro || "a IA não escreveu" }];
      await gravarDisparo(novo, d2);
      if (r.texto) mandou++;
      if (!novo.fila.length) break;
      const espera = intervalo[0] + Math.random() * (intervalo[1] - intervalo[0]);
      if (Date.now() - inicio + espera > tempoMs - 40e3) break;
      await pausa(espera);
    }
    d = await lerDisparo();
    if (d && d.status === "rodando" && !d.fila.length) {
      const fim = { ...d, status: "concluido", concluidoEm: agoraISO() };
      await gravarDisparo(fim, d);
      const E2 = await carregar([]);
      logTime(E2, "followup", `Disparo de oferta concluído: ${d.enviados.length} enviado(s), ${d.falhas.length} falha(s), ${d.pulados.length} pulado(s).`);
      E2.N.mensagemAoDono(`📣 Disparo da oferta concluído: *${d.enviados.length}* enviado(s)${d.falhas.length ? `, ${d.falhas.length} falha(s)` : ""}${d.pulados.length ? `, ${d.pulados.length} pulado(s)` : ""}.\n"${d.oferta.slice(0, 160)}"`);
      await avisarDono(E2);
      await salvar(E2);
      return { continuar: false, mandou };
    }
    return { continuar: Boolean(d && d.status === "rodando" && d.fila.length), mandou };
  } finally {
    await banco.soltar("disparo").catch(() => {});
  }
}

// ---------------------------------------------------------------- setor de marketing (Nina, 6º andar)
/** Posts recentes das lojas de referência e da própria loja pela API do Instagram (mesmas chaves do app Agente). */
async function instagramDoDia(contas, agora = new Date()) {
  const env = ambiente();
  const avisos = [];
  if (!env.META_ACCESS_TOKEN || !env.IG_USER_ID) {
    if (contas.length) avisos.push("Sem META_ACCESS_TOKEN e IG_USER_ID na Vercel: as lojas de referência entram só pela pesquisa na internet.");
    return { lojas: [], proprios: [], avisos };
  }
  const graph = async (caminho, campos) => {
    const u = new URL(`https://graph.facebook.com/${env.META_GRAPH_VERSION || "v27.0"}/${caminho}`);
    for (const [k, v] of Object.entries(campos)) u.searchParams.set(k, v);
    u.searchParams.set("access_token", env.META_ACCESS_TOKEN);
    const r = await fetch(u);
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) throw new Error(d.error?.message || `erro ${r.status}`);
    return d;
  };
  const CAMPOS = "caption,like_count,comments_count,media_type,media_product_type,permalink,timestamp";
  const inicio = agora.getTime() - 3 * 864e5;
  const lojas = [];
  for (const conta of contas.slice(0, 8)) {
    try {
      const { business_discovery: bd } = await graph(env.IG_USER_ID, { fields: `business_discovery.username(${conta}){username,followers_count,media.limit(15){${CAMPOS}}}` });
      const posts = (bd.media?.data || []).map((p) => ({ ...p, caption: String(p.caption || "").slice(0, 400) }));
      lojas.push({ username: bd.username, seguidores: bd.followers_count, recentes: posts.filter((p) => new Date(p.timestamp).getTime() >= inicio), paraComparar: posts.filter((p) => new Date(p.timestamp).getTime() < inicio).map(({ like_count, comments_count, media_product_type }) => ({ like_count, comments_count, media_product_type })) });
    } catch (e) { avisos.push(`Não consegui ler @${conta}: ${e.message}`); }
  }
  let proprios = [];
  try { proprios = ((await graph(`${env.IG_USER_ID}/media`, { fields: CAMPOS, limit: "8" })).data || []).map((p) => ({ ...p, caption: String(p.caption || "").slice(0, 300) })); }
  catch (e) { avisos.push(`Não consegui ler os posts da loja: ${e.message}`); }
  return { lojas, proprios, avisos };
}
/** Gera a pauta do dia (pesquisa + Instagram + clientes + estoque) e guarda em "marketing". */
async function gerarMarketing(agora = new Date()) {
  { // conta as tentativas do dia: se a IA falhar, a rotina não fica tentando o dia inteiro
    const E0 = await carregar([]);
    const tt = E0.S.config.time?.marketingTentou;
    E0.S.config.time = { ...(E0.S.config.time || {}), marketingTentou: { data: dataLocalISO(agora), n: tt?.data === dataLocalISO(agora) ? tt.n + 1 : 1 } };
    E0.sujos.add("config");
    await salvar(E0);
  }
  const E = await carregar([]);
  const contas = (E.S.config.marketing?.contas || []).map((c) => String(c).replace(/^@/, "").trim()).filter(Boolean);
  const recentes = E.S.contatos.filter((c) => !c.teste && new Date(c.atualizadoEm || 0) > new Date(agora.getTime() - 2 * 864e5)).sort((a, b) => String(b.atualizadoEm || "").localeCompare(String(a.atualizadoEm || ""))).slice(0, 60).map((c) => c.id);
  await carregarConversas(E, recentes);
  const [pesq, ig] = await Promise.all([
    E.N.pesquisaMarketing({ agora, contas }).catch((e) => ({ texto: "", fontes: [], erro: e.message })),
    instagramDoDia(contas, agora),
  ]);
  const avisos = [...ig.avisos, ...(pesq.erro ? [`Pesquisa na internet falhou: ${pesq.erro}`] : [])];
  const pauta = await E.N.pautaMarketing({ agora, pesquisa: pesq.texto, lojas: ig.lojas, proprios: ig.proprios, avisos });
  pauta.fontes = pesq.fontes || [];
  pauta.lojasLidas = ig.lojas.map((l) => l.username);
  const k = "marketing";
  const atual = (await banco.ler([k])).get(k) || { dias: {} };
  const novo = { ...atual, dias: { ...(atual.dias || {}), [pauta.data]: pauta } };
  for (const d of Object.keys(novo.dias).sort().slice(0, -10)) delete novo.dias[d];
  await banco.gravar(new Map([[k, novo]]), new Map([[k, atual]]));
  const n = pauta.stories.length + pauta.reels.length + pauta.ideias.length;
  E.S.config.time = { ...(E.S.config.time || {}), marketingHoje: { data: pauta.data, em: pauta.geradoEm, n, estrategia: String(pauta.resumo?.estrategiaDoDia || "").slice(0, 200) } };
  logTime(E, "marketing", `Pauta de hoje pronta: ${pauta.ideias.length} ideias, ${pauta.stories.length} stories e ${pauta.reels.length} reels.${pauta.lojasLidas.length ? ` Li ${pauta.lojasLidas.length} loja(s) no Instagram.` : ""}`);
  await salvar(E);
  return { data: pauta.data, n };
}
/** A pauta de um dia (ou a mais recente) para a página /time. */
export async function verMarketing(data) {
  const m = (await banco.ler(["marketing"])).get("marketing") || { dias: {} };
  const datas = Object.keys(m.dias || {}).sort().reverse();
  const E = await carregar([]);
  return { datas, pauta: m.dias?.[data || datas[0]] || null, contas: E.S.config.marketing?.contas || [], instagram: Boolean(ambiente().META_ACCESS_TOKEN && ambiente().IG_USER_ID) };
}
/** Uma vez por dia (a partir das 8 h): se a pauta de hoje ainda não saiu, ela é devida. */
export async function marketingDevido(agora = new Date()) {
  if (!ambiente().ANTHROPIC_API_KEY) return false;
  const E = await carregar([]);
  if (E.S.config.marketing?.auto === false || partesBR(agora).hora < 8) return false;
  const t = E.S.config.time || {};
  return t.marketingHoje?.data !== dataLocalISO(agora) && !(t.marketingTentou?.data === dataLocalISO(agora) && t.marketingTentou.n >= 2);
}
/** Uma vez por dia (a partir das 9 h) o separador relê os últimos 10 dias. */
async function separadorDiario(agora = new Date()) {
  if (!ambiente().ANTHROPIC_API_KEY) return null;
  const E = await carregar([]);
  if (E.S.config.time?.separadorAuto === false || E.S.config.time?.separadorDia === dataLocalISO(agora) || partesBR(agora).hora < 9) return null;
  return acaoTime("separar", { agora });
}

/** Reativações que o dono agendou (pelo WhatsApp ou no CRM) e já venceram: a IA relê, manda e avisa o dono. */
export async function reativacoesAgendadas({ agora = new Date() } = {}) {
  if (!ambiente().ANTHROPIC_API_KEY) return null;
  const E0 = await carregar([]);
  if (E0.S.config.followup?.parado) return null; // botão "Parar follow-ups"
  const devidas = E0.N.reativacoesDevidas(agora);
  if (!devidas.length) return null;
  if (!(await banco.travar("reativacoes", 300))) return null;
  const feitas = [];
  try {
    for (const item of devidas.slice(0, 10)) {
      const r = await processarContato(item.id, { campanha: item, enviar: true, forcar: true }).catch((e) => ({ erro: e.message }));
      feitas.push({ id: item.id, ...r });
    }
    const E = await carregar([]);
    for (const f of feitas) {
      const c = E.N.contato(f.id);
      E.N.mensagemAoDono(f.texto ? `📅 Reativei *${E.N.nomeCli(c)}* como você pediu:\n"${String(f.texto).slice(0, 300)}"` : `⚠️ Não consegui reativar *${E.N.nomeCli(c)}* agora${f.erro ? ` (${f.erro})` : ""}.`);
    }
    await avisarDono(E);
    await salvar(E);
    return { feitas };
  } finally {
    await banco.soltar("reativacoes").catch(() => {});
  }
}

/**
 * Releitura (a cada 2 h, configurável): a IA relê as últimas 20 conversas e realoca os contatos
 * (etiqueta, fase, temperatura, origem). Roda na rotina e depois das mensagens que chegam; o intervalo
 * fica em config.releitura.ultimaEm. Lead de anúncio descoberto com mensagem sem resposta recente: a IA atende.
 */
export async function releituraAutomatica({ agora = new Date(), forcar = false } = {}) {
  if (!ambiente().ANTHROPIC_API_KEY) return null;
  const devido = (cfg) => cfg.ativo !== false && (forcar || !cfg.ultimaEm || agora - new Date(cfg.ultimaEm) >= (Number(cfg.horas) || 2) * 3600e3 - 60e3);
  if (!devido((await carregar([])).S.config.releitura || {})) return null;
  if (!(await banco.travar("releitura", 600))) return null;
  try {
    const E = await carregar([]);
    const cfg = E.S.config.releitura || {};
    if (!devido(cfg)) return null;
    const ids = [...E.S.contatos].filter((c) => !c.teste).sort((a, b) => String(b.atualizadoEm || "").localeCompare(String(a.atualizadoEm || ""))).slice(0, Number(cfg.conversas) || 20).map((c) => c.id);
    await carregarConversas(E, ids);
    const eraAnuncio = new Set(E.S.contatos.filter((c) => c.origemLead === "anuncio").map((c) => c.id));
    const mudancas = await E.N.relerConversas(ids);
    E.S.config.releitura = { ...cfg, ultimaEm: agora.toISOString(), resumo: `${ids.length} conversa(s) relida(s), ${mudancas.length} contato(s) realocado(s)` };
    E.sujos.add("config");
    await salvar(E);
    const ultimaDe = (id) => (E.S.conv[id]?.mensagens || []).filter((m) => m.de !== "evento").at(-1);
    const atender = ids.filter((id) => !eraAnuncio.has(id) && E.N.contato(id)?.origemLead === "anuncio").filter((id) => {
      const ult = ultimaDe(id);
      return ult?.de === "cliente" && agora - new Date(ult.em) < 24 * 3600e3;
    });
    const deDia = E.N.naJanela(agora) - agora <= 60e3;
    for (const id of atender) {
      const ult = ultimaDe(id);
      // Até 1 h: responde normal. Mais que isso (só de dia): pede desculpa pela demora e responde.
      if (agora - new Date(ult.em) < 3600e3) await processarContato(id).catch((e) => console.error("releitura:", e.message));
      else if (deDia) await processarContato(id, { campanha: { id, tipo: "repescagem", situacao: "sem_resposta", dias: 0 } }).catch((e) => console.error("releitura:", e.message));
    }
    return { relidas: ids.length, mudancas, atendidos: atender };
  } finally {
    await banco.soltar("releitura").catch(() => {});
  }
}

/** Conversas sem etiqueta (ex.: as que vieram do histórico): até 24 por rodada da rotina. */
export async function etiquetarAtrasadas({ limite = 24 } = {}) {
  if (!ambiente().ANTHROPIC_API_KEY) return null;
  if (!(await banco.travar("etiquetas", 240).catch(() => false))) return null;
  try {
    const E = await carregar([]);
    const ids = [...E.S.contatos].filter((c) => !c.teste && !c.categoriaManual && !c.categoria).sort((a, b) => String(b.atualizadoEm).localeCompare(String(a.atualizadoEm))).slice(0, limite * 2).map((c) => c.id);
    await carregarConversas(E, ids);
    const faltam = ids.filter((id) => E.N.precisaEtiqueta(E.N.contato(id))).slice(0, limite);
    if (!faltam.length) return { feitas: 0 };
    const feitas = await E.N.etiquetarContatos(faltam);
    await salvar(E);
    return { feitas };
  } finally { await banco.soltar("etiquetas").catch(() => {}); }
}

/** Horário de rodada do agente agora? ("10:00, 14:00, 18:00": vale até 3 h depois de cada um). */
function rodadaDoAgente(f, agora) {
  const p = partesBR(agora);
  const min = p.hora * 60 + p.minuto;
  const dia = `${p.ano}-${String(p.mes).padStart(2, "0")}-${String(p.dia).padStart(2, "0")}`;
  for (const h of String(f.horarios || "10:00, 14:00, 18:00").split(/[,;\s]+/).filter(Boolean)) {
    const [hh, mm] = h.split(":").map(Number);
    const ini = hh * 60 + (mm || 0);
    if (min >= ini && min < ini + 180) return `${dia}:${h}`;
  }
  return null;
}
/**
 * Agente de follow-up: nas rodadas do dia, reativa quem parou depois da proposta (3 dias) e faz o
 * pós-venda (7 dias depois da compra). Cada rodada roda uma vez só (trava do dia).
 */
export async function agenteFollowup(E, agora = new Date(), { limite = 10 } = {}) {
  if (E.S.config.followup?.parado) return { rodada: null, parado: true }; // botão "Parar follow-ups"
  const rodada = rodadaDoAgente(E.S.config.followup, agora);
  if (!rodada) return { rodada: null };
  if (!(await banco.travar(`agente-fu:${rodada}`, 20 * 3600))) return { rodada, jaRodou: true };
  const recentes = E.S.contatos.filter((c) => !c.teste && new Date(c.atualizadoEm || 0) > new Date(agora.getTime() - 40 * 864e5)).map((c) => c.id);
  await carregarConversas(E, recentes);
  const devidas = E.N.campanhasDevidas(agora);
  await salvar(E);
  const feitos = [];
  for (const item of devidas.slice(0, limite)) feitos.push({ id: item.id, tipo: item.tipo, ...(await processarContato(item.id, { campanha: item })) });
  return { rodada, devidas: devidas.length, feitos };
}

/**
 * Inspetor de vendas automático (Cérebro da IA > Inspetor): uma vez por dia, em horário comercial,
 * se teve conversa nova desde a última inspeção. O resumo vai para o WhatsApp do dono.
 */
export async function inspecaoAutomatica({ agora = new Date() } = {}) {
  const E = await carregar([]);
  const cfg = E.S.config.inspetor || {};
  if (!cfg.auto) return null;
  if (cfg.ultimaEm && agora - new Date(cfg.ultimaEm) < 20 * 3600e3) return null;
  const h = partesBR(agora).hora;
  if (h < 9 || h >= 21) return null;
  if (!(await banco.travar("inspetor", 600))) return null;
  try {
    const recentes = [...E.S.contatos].filter((c) => !c.teste).sort((a, b) => String(b.atualizadoEm).localeCompare(String(a.atualizadoEm))).slice(0, 15);
    await carregarConversas(E, recentes.map((c) => c.id));
    const lista = E.N.conversasParaInspecionar(Number(cfg.conversas) || 3);
    const nova = lista.some((c) => (E.S.conv[c.id]?.mensagens || []).some((m) => m.de === "cliente" && (!cfg.ultimaEm || m.em > cfg.ultimaEm)));
    if (!lista.length || !nova) return { nada: true };
    const insp = await E.N.inspecionar();
    E.N.mensagemAoDono(E.N.resumoInspecao(insp));
    return { id: insp.id, nota: insp.nota, melhorias: insp.melhorias.length };
  } finally {
    await avisarDono(E);
    await salvar(E).catch((e) => console.error("salvar:", e.message));
    await banco.soltar("inspetor").catch(() => {});
  }
}

/** A partir de agora a IA responde: o que chegou antes vira só registro no CRM. */
export async function marcarInicioAtendimento() {
  const E = await carregar([]);
  E.S.config.atendimento.ativoDesde = agoraISO();
  E.sujos.add("config");
  await salvar(E);
  return E.S.config.atendimento.ativoDesde;
}

/** Modo de atendimento (botão /modo). */
export async function lerModo() {
  const E = await carregar([]);
  const a = E.S.config.atendimento;
  return { modoDia: a.modoDia, noturno: E.N.noturno(), agora: E.N.modoEfetivo(null), noiteAtiva: a.noiteAtiva, noiteInicio: a.noiteInicio, noiteFim: a.noiteFim };
}
export async function trocarModo(modoDia) {
  const E = await carregar([]);
  E.S.config.atendimento.modoDia = modoDia;
  E.sujos.add("config");
  await salvar(E);
  return lerModo();
}

/** O dono mandou uma mensagem pelo CRM: vai para o WhatsApp do cliente. */
export async function enviarDoCrm(contatoId, { texto = "", audio = null } = {}) {
  const contatos = (await banco.ler(["contatos"])).get("contatos") || [];
  const c = contatos.find((x) => x.id === contatoId);
  if (!c || !telefoneDe(c)) throw new Error("Este cliente não tem WhatsApp.");
  if (audio) return enviarAudio(telefoneDe(c), audio, 2);
  if (!String(texto).trim()) throw new Error("Mensagem vazia.");
  return enviarTexto(telefoneDe(c), semTagsDeVoz(String(texto).replace(MARCA_AUDIO, "")), Math.min(6, 1 + Math.round(String(texto).length / 50)));
}
