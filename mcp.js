// mcp.js - Conector MCP pro Muse (04/12/2026: o grupo acabou; o dono conversa só com o Muse). O Muse é a conversa; este
// conector é o cérebro de números da Nutri: as mesmas contas (progresso, meta do dia, calibração, previsão, TACO) e os
// mesmos registros (refeição, peso, água, álcool) no MESMO banco. Tudo o que já existia continua: histórico, app, espelho
// no Drive, relógio, fechamento do dia.
//
// - Rota POST /mcp (index.js), Streamable HTTP sem sessão (cada pedido é um servidor novo).
// - Autenticação: MCP_TOKEN no Render. O Muse manda "Authorization: Bearer <token>" (ou o cabeçalho x-api-key). Sem
//   MCP_TOKEN definido o conector fica desligado (503).
// - Uma pessoa só: o perfil de MCP_PERFIL_JID (ou ADMIN_JID). Nenhuma ferramenta lê ou grava dado de outra pessoa.
// - As leituras rodam os mesmos !comandos do WhatsApp dentro de capturarEnvios: o texto que iria pro WhatsApp volta pro
//   Muse (gráfico volta como imagem). Nada é mandado no WhatsApp.
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import { buscarPerfil, registrarRefeicao, registrarPesagem, registrarHabito, salvarPerfil } from './mongo.js';
import { tratarComando } from './comandos.js';
import { capturarEnvios } from './whatsapp.js';
import { lembrar, garantirDiaAtual } from './dia.js';
import { agora, marcaDeTempo, slotDaHora, minutosDe, SLOTS } from './util.js';
import { lerTipoRefeicao } from './resumo.js';
import { blocoAncoras } from './taco.js';

const JID_CONVERSA = 'muse@mcp'; // destino fictício: tudo dentro de capturarEnvios volta pra ferramenta

/** Puro. O pedido traz o token certo? 'ok' | 'sem-token' (conector desligado) | 'negado'. Comparação em tempo constante. */
export function autorizarMcp(headers = {}, token = process.env.MCP_TOKEN) {
  const esperado = String(token || '').trim();
  if (esperado.length < 16) return 'sem-token';
  const auth = String(headers.authorization || headers.Authorization || '');
  const recebido = (/^Bearer\s+(.+)$/i.exec(auth)?.[1] || headers['x-api-key'] || '').trim();
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'negado';
}

/** O perfil do dono (único que o conector enxerga). Lança se não houver. */
async function dono() {
  const jid = String(process.env.MCP_PERFIL_JID || process.env.ADMIN_JID || '').trim();
  if (!jid) throw new Error('MCP_PERFIL_JID/ADMIN_JID não definido');
  const p = await buscarPerfil([jid]);
  if (!p?.onboarded) throw new Error('perfil do dono não encontrado no banco');
  return p;
}

const texto = (t) => ({ content: [{ type: 'text', text: String(t || '(sem resposta)') }] });
const erro = (e) => ({ isError: true, content: [{ type: 'text', text: `Erro: ${String(e?.message || e).slice(0, 300)}` }] });

/** Roda um !comando como o dono e devolve o que ele teria respondido no WhatsApp (texto e imagens). */
export async function rodarComando(linha, { perfil, tratar = tratarComando } = {}) {
  const p = perfil || (await dono());
  await garantirDiaAtual().catch(() => {});
  let tratado = false;
  const saida = await capturarEnvios(async () => {
    tratado = await tratar({ texto: linha, jids: p.jids, jidGrupo: JID_CONVERSA, msg: undefined, dia: agora().dia, nomeContato: p.nome, batizar: async () => {} });
  });
  if (!tratado) return texto(`Comando não reconhecido: ${linha}`);
  const content = [];
  for (const s of saida) {
    if (s.tipo === 'imagem' && s.buffer) {
      content.push({ type: 'image', data: Buffer.from(s.buffer).toString('base64'), mimeType: 'image/png' });
      if (s.texto) content.push({ type: 'text', text: s.texto });
    } else if (s.texto) content.push({ type: 'text', text: s.texto });
  }
  return content.length ? { content } : texto('(o comando rodou e não devolveu texto)');
}

/** Puro. Slot a partir do tipo dito ("almoço", "jantar"...) ou da hora local. */
export function slotDe(tipo, horaLocal) {
  const dito = tipo ? lerTipoRefeicao(`Refeição: ${tipo}`) : null;
  return dito || slotDaHora(horaLocal).id;
}

/** Registra uma refeição com os números que o Muse estimou (sempre um registro novo). */
async function gravarRefeicao({ descricao, kcal, proteina, carbo, gordura, tipo, hora }) {
  const p = await dono();
  const tempo = marcaDeTempo(p);
  const horaLocal = /^\d{1,2}:\d{2}$/.test(hora || '') ? hora.padStart(5, '0') : tempo.horaLocal;
  const minutos = minutosDe(horaLocal);
  const slot = slotDe(tipo, horaLocal);
  const estimativa = { kcal: Math.round(kcal), p: Math.round(proteina ?? 0), c: Math.round(carbo ?? 0), g: Math.round(gordura ?? 0) };
  await registrarRefeicao({ jid: p.jids[0], nome: p.nome, dia: tempo.dia, hora: tempo.hora, horaLocal, minutos, slot, resumo: descricao.slice(0, 120), descricao, estimativa, manual: true, origem: 'muse', sempreNova: true });
  await lembrar({ hora: agora().hora, jid: p.jids[0], nome: p.nome, texto: `(registrado pelo Muse) ${descricao}`, tipo: 'texto', refeicao: slot }).catch(() => {});
  const nome = SLOTS.find((s) => s.id === slot)?.nome || slot;
  console.log(`[mcp] refeição registrada: ${nome} ${horaLocal} ~${estimativa.kcal} kcal`);
  return `✅ Registrado: ${nome} às ${horaLocal} do dia ${tempo.dia}: ${descricao} (${estimativa.kcal} kcal · P ${estimativa.p} g · C ${estimativa.c} g · G ${estimativa.g} g).`;
}

/** As ferramentas, num McpServer novo (sem sessão: um por pedido). */
export function criarServidorMcp({ comando = rodarComando } = {}) {
  const s = new McpServer({ name: 'nutri', version: '1.0.0' });
  const leitura = (nome, descricao, linha, extra = {}) =>
    s.registerTool(nome, { description: descricao, inputSchema: extra.schema || {}, annotations: { readOnlyHint: extra.escrita ? false : true } }, async (args) => {
      try {
        console.log(`[mcp] ${nome}`);
        return await comando(typeof linha === 'function' ? linha(args || {}) : linha);
      } catch (e) {
        return erro(e);
      }
    });

  leitura('hoje', 'O dia de hoje: refeições registradas com kcal e macros, total, meta do dia (calibrada pela balança), proteína, balanço com o relógio, sequência e visão de 7/30 dias.', '!hoje');
  leitura('progresso', 'Veredito do progresso do peso (tendência de 28 dias com intervalo de confiança, ritmo x meta, registro x balança, conselho de comida). Use antes de dizer se o Lucas está no ritmo.', '!progresso');
  leitura('tendencia', 'Tendência de peso, gordura e massa magra semana a semana (até 12 semanas) e projeção até a meta/etapa.', '!tendencia');
  leitura('treino', 'Treinos do Hevy dos últimos 28 dias: séries por grupo muscular, volume, RPE, 1RM estimado e exercícios subindo/parados.', '!treino');
  leitura('relogio', 'Resumo do relógio (Galaxy Watch): peso, gordura, sono, passos, gasto, frequência de repouso, energia.', '!relogio');
  leitura('perfil', 'Ficha do Lucas: peso, altura, objetivo, meta, cidade, dieta, produtos fixos, horários e rotina observada.', '!perfil');
  leitura('pasta_e_notas', 'Arquivos da pasta do Lucas no Drive (dossiê, exames) e as notas que a Nutri guardou sobre ele.', '!dossie');
  leitura('reflexao', 'A reflexão mais recente sobre o Lucas e as hipóteses abertas/confirmadas/refutadas.', '!reflexao');
  leitura('pensamentos', 'Os pensamentos de hoje sobre o Lucas (o que mudou no dia, sinais).', '!pensamentos');
  // "limpar/zerar" apaga a despensa inteira: não fica exposto ao agente (só pelo WhatsApp/app)
  leitura('despensa', 'Despensa atual. Sem argumento lista; com acao altera, ex.: "add 1 kg arroz", "tirar leite", "acabando ovos".', ({ acao }) => `!despensa${acao && !/^\s*(limpar|zerar)\b/i.test(acao) ? ` ${acao}` : ''}`, {
    schema: { acao: z.string().max(200).optional().describe('opcional: "add ...", "tirar ...", "acabando ..."') },
    escrita: true,
  });
  leitura('atividades', 'Atividades fixas (vôlei etc.). Sem argumento lista; com acao: "sim" (teve hoje), "não" (não teve), "nova ...", "remover ...".', ({ acao }) => `!atividade${acao ? ` ${acao}` : ''}`, {
    schema: { acao: z.string().max(200).optional() },
    escrita: true,
  });
  leitura('plano', 'Gera o plano da semana (refeições do padrão real, meta por dia, despensa primeiro, lista de compras). Demora ~1 min. "limpar" apaga o plano.', ({ pedido }) => `!plano${pedido ? ` ${pedido}` : ''}`, {
    schema: { pedido: z.string().max(300).optional().describe('opcional: ajuste do plano ou "limpar"') },
    escrita: true,
  });
  leitura('grafico', 'Gráfico dos últimos 30 dias (peso, calorias) como imagem.', '!grafico');
  leitura('apagar_refeicao', 'Apaga um registro de refeição de hoje pela hora ("11:03") ou o último ("ultimo").', ({ ref }) => `!apagar ${ref || 'ultimo'}`, {
    schema: { ref: z.string().max(10).optional().describe('"HH:MM" do registro ou "ultimo"') },
    escrita: true,
  });

  s.registerTool(
    'registrar_refeicao',
    {
      description:
        'Registra uma refeição que o Lucas COMEU (nunca um plano). Com kcal: grava os números que você estimou. Sem kcal: a Nutri estima pela descrição (TACO e rótulos) e grava. Sempre cria um registro novo; para corrigir, apague o errado e registre de novo.',
      inputSchema: {
        descricao: z.string().min(2).max(600).describe('itens e quantidades, ex.: "150 g de arroz, 100 g de feijão preto, 150 g de frango"'),
        tipo: z.string().max(30).optional().describe('café, lanche da manhã, almoço, lanche, jantar ou ceia; sem ele vale o horário'),
        hora: z.string().max(5).optional().describe('HH:MM em que comeu, se não foi agora'),
        kcal: z.number().min(0).max(5000).optional(),
        proteina: z.number().min(0).max(400).optional(),
        carbo: z.number().min(0).max(800).optional(),
        gordura: z.number().min(0).max(400).optional(),
      },
      annotations: { readOnlyHint: false },
    },
    async (a) => {
      try {
        if (a.kcal == null) return await comando(`!refeicao ${a.tipo ? `${a.tipo} ` : ''}${a.descricao}`);
        return texto(await gravarRefeicao(a));
      } catch (e) {
        return erro(e);
      }
    }
  );

  s.registerTool(
    'registrar_peso',
    {
      description: 'Registra o peso que o Lucas disse (o do relógio já entra sozinho). Um por dia por fonte.',
      inputSchema: { kg: z.number().min(25).max(300), gordura: z.number().min(2).max(70).optional().describe('% de gordura, se tiver') },
      annotations: { readOnlyHint: false },
    },
    async ({ kg, gordura }) => {
      try {
        const p = await dono();
        const { dia, horaLocal } = marcaDeTempo(p);
        await registrarPesagem({ jid: p.jids[0], nome: p.nome, dia, peso: kg, gordura, fonte: 'digitada', hora: horaLocal });
        await salvarPerfil({ jids: p.jids, peso: kg }).catch(() => {});
        console.log(`[mcp] peso ${kg} kg em ${dia}`);
        return texto(`✅ Peso ${String(kg).replace('.', ',')} kg${gordura != null ? ` e ${String(gordura).replace('.', ',')}% de gordura` : ''} registrado em ${dia}.`);
      } catch (e) {
        return erro(e);
      }
    }
  );

  s.registerTool(
    'registrar_agua_alcool',
    {
      description: 'Soma água (ml) e/ou doses de álcool de hoje. 1 dose = 1 lata de cerveja, 1 taça de vinho ou 1 dose de destilado.',
      inputSchema: { agua_ml: z.number().min(0).max(5000).optional(), alcool_doses: z.number().min(0).max(20).optional() },
      annotations: { readOnlyHint: false },
    },
    async ({ agua_ml = 0, alcool_doses = 0 }) => {
      try {
        if (!(agua_ml > 0) && !(alcool_doses > 0)) return texto('Nada a registrar (água e álcool vazios).');
        const p = await dono();
        const { dia } = marcaDeTempo(p);
        await registrarHabito({ jid: p.jids[0], nome: p.nome, dia, agua_ml, alcool_doses });
        return texto(`✅ Registrado em ${dia}: ${agua_ml > 0 ? `${agua_ml} ml de água` : ''}${agua_ml > 0 && alcool_doses > 0 ? ' e ' : ''}${alcool_doses > 0 ? `${alcool_doses} dose(s) de álcool` : ''}.`);
      } catch (e) {
        return erro(e);
      }
    }
  );

  s.registerTool(
    'estimar_taco',
    {
      description:
        'Valores oficiais da tabela TACO (e rótulos típicos) para os alimentos citados com porção, ex.: "200 g de arroz, 2 ovos, 3 fatias de pão de forma". Use para copiar os números exatos antes de registrar; some o que não estiver na tabela (óleo, molho).',
      inputSchema: { texto: z.string().min(2).max(600) },
      annotations: { readOnlyHint: true },
    },
    async ({ texto: t }) => {
      const bloco = blocoAncoras(t);
      return texto(bloco || `Nenhum alimento da TACO reconhecido em "${t.slice(0, 80)}". Estime pelo conhecimento geral ou pelo rótulo.`);
    }
  );

  return s;
}

/** Handler do Express pra POST /mcp. */
export async function tratarMcp(req, res) {
  const auth = autorizarMcp(req.headers);
  if (auth !== 'ok') {
    if (auth === 'negado') console.warn('[mcp] pedido sem o token certo');
    return res.status(auth === 'sem-token' ? 503 : 401).json({ jsonrpc: '2.0', error: { code: -32001, message: auth === 'sem-token' ? 'conector desligado (MCP_TOKEN)' : 'não autorizado' }, id: null });
  }
  const servidor = criarServidorMcp();
  try {
    const transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transporte.close();
      servidor.close();
    });
    await servidor.connect(transporte);
    await transporte.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp] erro:', e.message);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'erro interno' }, id: null });
  }
}
