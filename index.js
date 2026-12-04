// index.js - NutriBot: nutricionista de bolso (simpática, sincera e engraçada) no WhatsApp
// Baileys (WhatsApp) + MongoDB Atlas (sessão/perfis) + Gemini (IA) + Google Drive (cérebro .md)
//
// Este arquivo é só o boot: carrega o estado, sobe o servidor HTTP (anti-sleep, QR, admin), conecta o WhatsApp,
// agenda os crons e cuida do desligamento. A lógica vive nos módulos:
//   mensagens.js  fluxo de cada mensagem (apresentação, cadastro, resposta da IA, registro de refeição)
//   comandos.js   !comandos do grupo
//   dia.js        memória do dia, daily note, fechamento do dia/semana, revisão mensal
//   cobranca.js   cobrança de refeição atrasada
//   revisao.js    revisão (pelo Gemini) do que saiu por reserva externa; corrige no grupo se errou
//   whatsapp.js   conexão, reconexão, envio
//   perfis.js     perfis com horários habituais e atualização de dados
//   estado.js     estado compartilhado e fila única

import 'dotenv/config';
import express from 'express';
import cron from 'node-cron';
import QRCode from 'qrcode';

import { conectarMongo, garantirIndices, fecharMongo, listarPerfis, carregarMemoria, persistirMemoria, carregarPersona, lerConfig, salvarConfig, refeicoesDosDias, carregarAprendizados, colecao, guardarHistoricoGrupo } from './mongo.js';
import { iniciarDrive, verificarCredencial } from './drive.js';
import * as ia from './gemini.js';
import { carregarConhecimento } from './conhecimento.js';
import { dossieDe, pastaDe } from './pessoas.js';
import { receberEnvio } from './relogio.js';
import { reservasDisponiveis } from './reservas.js';
import { TZ, agora, comTempo, diasAnteriores, diaSeguinte, registroDaConversa } from './util.js';
import { estado, naFila, GRUPO_PERMITIDO } from './estado.js';
import { iniciarWhatsApp, numeroDoBot, nomeNoWhatsApp, desvincular, encerrarSocket, desconectadoHaMin, assinarPresenca, vigiarConexao, meusJids, pedirCodigoPareamento, temNumeroParaParear } from './whatsapp.js';
import { criarRetomada, AVISO_VOLTA_MIN } from './retomada.js';
import { garantirDiaAtual, fecharDia, estudar, gravarDiario, diarioPendente, normalizarNomesNaMemoria, sincronizarRefeicoesNaMemoria, pedirPesagem, fecharMes, falaProgramada, repetirPendentesDrive } from './dia.js';
import { avisarAdmin } from './avisos.js';
import { paginaInicial, paginaPrivacidade } from './paginas.js';
import { verificarCobrancas, ATRASO_COBRANCA_MIN } from './cobranca.js';
import { revisarPendentes } from './revisao.js';
import { garantirIndiceVetorial } from './memoria_semantica.js';
import { carregarUsoClaude } from './claude.js';
import { enfileirarMensagem, apresentarNaFila, receberNovoMembro, chaveGrupo, salvarFilaPendente, restaurarFilaPendente, enfileirarResgatadas, marcarDesculpaDada } from './mensagens.js';
import { oferecerPlano } from './comandos.js';
import { verificarAtividades } from './atividades.js';
import { perguntarValidades, receberNotaDoApp } from './despensa.js';
import { pensarTodos } from './pensamentos.js';
import { tokensRelogio } from './relogio.js';
import { enviar as enviarZap, grupoDesligado } from './whatsapp.js';
import { lembrar } from './dia.js';
import { criarApi } from './api.js';
import { tratarMcp } from './mcp.js';
import { garantirIndicesApp } from './api-auth.js';

// ============================================================
// Configuração
// ============================================================
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim(); // protege /logout e /status
// URL pública do serviço. O Render preenche RENDER_EXTERNAL_URL sozinho; KEEPALIVE_URL serve pra outros hosts.
const KEEPALIVE_URL = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/$/, '');
const KEEPALIVE_MIN = Number(process.env.KEEPALIVE_MINUTES) || 10; // Render free dorme após 15 min sem tráfego

// ============================================================
// Servidor anti-sleep + QR na web + rotas de administração
// ============================================================
const app = express();

app.get('/ping', (_req, res) => res.send('pong'));
// Página inicial e política de privacidade: o Google exige as duas URLs pra publicar o app OAuth (Drive + Agenda).
// O status em JSON, que era a raiz, continua em /estado.
app.get('/', (_req, res) => res.type('html').send(paginaInicial()));
app.get('/privacidade', (_req, res) => res.type('html').send(paginaPrivacidade()));
app.get('/estado', (_req, res) =>
  res.json({ status: estado.statusConexao, dia: estado.memoria.dia, mensagensHoje: estado.memoria.mensagens.length, grupo: estado.memoria.grupo })
);
// Dados do relógio direto do celular (app android/relogio): POST JSON com o cabeçalho x-relogio-token da pessoa.
// Fora da fila de mensagens de propósito: a fila engole erros (e aqui o app precisa receber o 401/404 de verdade),
// e o que isto grava (Mongo, um arquivo no Drive) não disputa nada com uma resposta em andamento.
app.post('/relogio', express.json({ limit: '4mb' }), async (req, res) => {
  try {
    const r = await receberEnvio({ token: req.get('x-relogio-token'), corpo: req.body, hoje: agora().dia, pastaDe, lembrar });
    res.json(r);
  } catch (e) {
    if (!e.status) console.error('[relogio] falha:', e.message);
    res.status(e.status || 500).json({ ok: false, erro: e.message });
  }
});
app.get('/relogio', (_req, res) => res.type('text').send('POST JSON aqui com o cabeçalho x-relogio-token (app Relógio do NutriBot).'));
// Cupom do mercado lido pelo app (1.4): o celular abre a página da NFC-e e manda o texto; mesmo token do relógio.
app.post('/nota', express.json({ limit: '2mb' }), async (req, res) => {
  // Responde na hora e processa em segundo plano: o app espera a resposta por no máximo 90 s, e ler a nota (Gemini +
  // Open Food Facts item a item) pode passar disso. O resultado vai pro grupo (confirmação curta ou motivo da falha).
  const tamanho = String(req.body?.texto || '').length;
  try {
    const tokens = tokensRelogio();
    const pessoa = String(req.body?.pessoa || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const token = req.get('x-relogio-token');
    if (!pessoa || !token || tokens[pessoa] !== String(token)) {
      console.warn(`[despensa] /nota recusada: token ou pessoa inválidos (pessoa="${pessoa.slice(0, 20)}", ${tamanho} chars, app ${req.body?.app || '?'})`);
      return res.status(401).json({ ok: false, erro: 'token ou pessoa inválidos' });
    }
    const perfil = (await listarPerfis()).find((p) => p.nome.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/\s+/)[0] === pessoa);
    if (!perfil) {
      console.warn(`[despensa] /nota recusada: pessoa "${pessoa}" não cadastrada`);
      return res.status(404).json({ ok: false, erro: 'pessoa não cadastrada' });
    }
    // diagnóstico do app (1.6): a página da SEFAZ não virou nota; o começo do que a tela mostrava fica 3 dias em notas_brutas
    if (req.body?.diagnostico) {
      const pagina = String(req.body.texto || '');
      console.warn(`[despensa] diagnóstico do app de ${perfil.nome}: ${String(req.body.motivo || '?').slice(0, 80)}; página (${pagina.length} chars): ${pagina.slice(0, 300).replace(/\s+/g, ' ')}`);
      await colecao('notas_brutas').insertOne({ jid: perfil.jids?.[0] || null, chave: req.body.chave || null, motivo: `app: ${String(req.body.motivo || 'diagnóstico').slice(0, 80)}`, url: String(req.body.url || '').slice(0, 300), texto: pagina.replace(/\d{3}\.\d{3}\.\d{3}-\d{2}/g, '[cpf]').slice(0, 20000), criadoEm: new Date() }).catch(() => {});
      return res.status(200).json({ ok: true, resumo: 'diagnóstico recebido' });
    }
    if (tamanho < 50) {
      console.warn(`[despensa] /nota recusada: texto vazio (${tamanho} chars) de ${perfil.nome}`);
      return res.status(400).json({ ok: false, erro: 'texto da nota vazio' });
    }
    const chave = req.body.chave || null;
    console.log(`[despensa] nota pelo app de ${perfil.nome} chegou: ${tamanho} chars${chave ? `, chave ${String(chave).slice(0, 8)}…` : ''} (app ${req.body?.app || '?'}); lendo em segundo plano`);
    res.status(200).json({ ok: true, recebido: true, resumo: 'cupom recebido, estou lendo; aviso no grupo quando entrar na despensa' });
    const grupo = estado.memoria.grupo;
    const primeiro = perfil.nome.split(' ')[0];
    const avisarGrupo = grupo
      ? async (t) => {
          await enviarZap(grupo, t);
          // a memória do dia precisa saber que o cupom entrou, senão o "só testando" seguinte vira cobrança de almoço
          await lembrar({ hora: agora().hora, jid: perfil.jids?.[0], nome: perfil.nome, texto: '(leu o cupom do mercado pelo app Relógio)', tipo: 'texto' }).catch(() => {});
          await lembrar({ hora: agora().hora, jid: null, nome: ia.nomeDaBot(), texto: t, tipo: 'bot' }).catch(() => {});
        }
      : null;
    const inicio = Date.now();
    comTempo(receberNotaDoApp({ perfil, chave, url: req.body.url || '', texto: req.body.texto, dia: agora().dia, avisarGrupo }), 5 * 60_000, 'leitura da nota do app')
      .then(async (r) => {
        console.log(`[despensa] nota pelo app de ${perfil.nome}: ${r.ok ? `${r.itens} itens${r.repetida ? ' (repetida)' : ''}` : r.erro} em ${Math.round((Date.now() - inicio) / 1000)} s`);
        // nota nova com itens já avisou o grupo dentro de receberNotaDoApp; os outros casos avisam aqui
        if (grupo && (!r.ok || r.repetida || !r.itens)) await enviarZap(grupo, r.ok ? r.confirmacao || r.resumo : `${primeiro}, o cupom chegou pelo app mas não consegui separar os itens (${r.erro}). Manda a foto do cupom aqui que eu leio pela imagem. 🧾`).catch(() => {});
      })
      .catch(async (e) => {
        console.error('[despensa] nota pelo app falhou:', e.message);
        if (grupo) await enviarZap(grupo, `${primeiro}, o cupom chegou pelo app mas eu travei lendo (${String(e.message).slice(0, 80)}). Manda a foto do cupom aqui que eu leio pela imagem. 🧾`).catch(() => {});
      });
  } catch (e) {
    console.error('[despensa] /nota:', e.message);
    if (!res.headersSent) res.status(500).json({ ok: false, erro: e.message });
  }
});
app.get('/qr', async (_req, res) => {
  const pagina = (corpo, recarregarEm) =>
    res.send(
      `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NutriBot QR</title></head>` +
        `<body style="font-family:sans-serif;text-align:center;padding:16px">${corpo}` +
        `<p><small>Status: ${estado.statusConexao} · página recarrega a cada ${recarregarEm}s</small></p>` +
        `<script>setTimeout(()=>location.reload(),${recarregarEm * 1000})</script></body></html>`
    );
  if (estado.statusConexao === 'conectado') return pagina(`<h2>✅ WhatsApp conectado</h2><p>${numeroDoBot() || ''}</p><p>Não precisa escanear nada.</p>`, 60);
  if (!estado.ultimoQR) return pagina(`<h2>⏳ Gerando QR novo...</h2><p>Aguarde alguns segundos, a página atualiza sozinha.</p>`, 5);
  const img = await QRCode.toDataURL(estado.ultimoQR, { width: 360 });
  pagina(
    `<h2>Escaneie no WhatsApp do número do BOT</h2><p>⋮ &rarr; Aparelhos conectados &rarr; Conectar um aparelho</p><img src="${img}" style="max-width:100%"/>` +
      `<p>O código muda a cada 20s. Deixe a câmera pronta antes de abrir.</p>` +
      (temNumeroParaParear() ? `<p><b>Sem outra tela?</b> <a href="/codigo">Conectar pelo número (código de 8 letras)</a></p>` : ''),
    20
  );
});
// Pareamento pelo número da bot (WHATSAPP_NUMERO): mostra o código de 8 letras que se digita no próprio celular dela.
// Não recarrega sozinha: um código novo invalida o anterior, e a pessoa pode estar digitando.
app.get('/codigo', async (_req, res) => {
  const pagina = (corpo) =>
    res.send(
      `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NutriBot código</title></head>` +
        `<body style="font-family:sans-serif;text-align:center;padding:16px;max-width:520px;margin:auto">${corpo}` +
        `<p><small>Status: ${estado.statusConexao}</small></p></body></html>`
    );
  if (estado.statusConexao === 'conectado') return pagina(`<h2>✅ WhatsApp conectado</h2><p>Não precisa de código.</p>`);
  try {
    const codigo = String(await pedirCodigoPareamento());
    const bonito = codigo.length === 8 ? `${codigo.slice(0, 4)}-${codigo.slice(4)}` : codigo;
    pagina(
      `<h2>Código para conectar a Nutri</h2><p style="font-size:44px;letter-spacing:6px;font-weight:bold;margin:18px 0">${bonito}</p>` +
        `<ol style="text-align:left;line-height:1.6"><li>No celular da Nutri, abra o WhatsApp</li><li>⋮ (ou Configurações) &rarr; <b>Aparelhos conectados</b> &rarr; <b>Conectar um aparelho</b></li>` +
        `<li>Toque em <b>Conectar com número de telefone</b> (embaixo da câmera)</li><li>Digite o código acima</li></ol>` +
        `<p>Vale uns 2 minutos. Se der erro, <a href="/codigo">gere outro</a>.</p>`
    );
  } catch (e) {
    pagina(`<h2>Não deu pra gerar o código</h2><p>${String(e.message).replace(/[<>]/g, '')}</p><p><a href="/codigo">Tentar de novo</a> · <a href="/qr">Usar o QR</a></p>`);
  }
});
// Rotas de administração (exigem ?token=ADMIN_TOKEN)
function autorizado(req, res) {
  if (!ADMIN_TOKEN) {
    res.status(403).send('Defina ADMIN_TOKEN nas variáveis de ambiente pra usar esta rota.');
    return false;
  }
  if (req.query.token !== ADMIN_TOKEN) {
    res.status(401).send('token inválido');
    return false;
  }
  return true;
}
app.get('/status', (req, res) => {
  if (!autorizado(req, res)) return;
  res.json({
    status: estado.statusConexao,
    numero: numeroDoBot(),
    nome: nomeNoWhatsApp(),
    dia: estado.memoria.dia,
    mensagensHoje: estado.memoria.mensagens.length,
    grupo: estado.memoria.grupo,
    keepalive: KEEPALIVE_URL ? `${KEEPALIVE_URL}/ping a cada ${KEEPALIVE_MIN} min` : 'desligado',
    uptimeMin: Math.round(process.uptime() / 60),
    desconectadoHaMin: estado.statusConexao === 'conectado' ? 0 : desconectadoHaMin(),
    tokensGeminiHoje: ia.usoDeHoje(),
    modelos: ia.situacaoModelos(),
    reservasExternas: reservasDisponiveis(),
  });
});
// Troca de número sem redeploy: desvincula o aparelho atual e gera um QR novo em /qr
app.get('/logout', async (req, res) => {
  if (!autorizado(req, res)) return;
  try {
    console.log('[admin] logout solicitado via HTTP');
    await desvincular();
    res.send('<h2>Desvinculado.</h2><p>Abra <a href="/qr">/qr</a> em alguns segundos e escaneie com o número do bot.</p>');
  } catch (e) {
    res.status(500).send('erro: ' + e.message);
  }
});
// API v1 do app NutriBot (Android): só leitura, token de aparelho (pareado com !app no privado do admin). O express.json
// e os erros em { erro: { codigo, mensagem } } valem só dentro de /api/v1; as rotas acima não mudam.
app.use('/api/v1', criarApi());
// Conector MCP do Muse (mcp.js): Streamable HTTP sem sessão; GET/DELETE não existem nesse modo
app.post('/mcp', express.json({ limit: '4mb' }), tratarMcp);
app.get('/mcp', (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'use POST' }, id: null }));
app.delete('/mcp', (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'use POST' }, id: null }));
app.listen(PORT, () => console.log(`[http] servidor na porta ${PORT} (GET /, /privacidade, /ping, /qr, /estado, /status?token=, /logout?token=)`));
console.log('[http] API do app em /api/v1 (POST /parear; GET /perfis, /perfis/:id/{hoje,refeicoes,progresso,corpo,nutri,resumos,eventos}, /integracoes; escrita: refeicoes, humor, eventos, pesagens, perfil)');

// Anti-sleep interno: o próprio bot bate na URL pública. Combine com um monitor externo (UptimeRobot / cron-job.org)
// pra cobrir o intervalo em que o processo está reiniciando.
if (KEEPALIVE_URL) {
  setInterval(() => {
    fetch(`${KEEPALIVE_URL}/ping`, { signal: AbortSignal.timeout(15_000) }).catch((e) =>
      console.warn('[keepalive] falhou:', e.message)
    );
  }, KEEPALIVE_MIN * 60_000).unref();
  console.log(`[keepalive] ping em ${KEEPALIVE_URL}/ping a cada ${KEEPALIVE_MIN} min`);
} else {
  console.log('[keepalive] desligado (sem RENDER_EXTERNAL_URL/KEEPALIVE_URL). Local isso é normal.');
}

async function checarDrive() {
  const problema = await verificarCredencial();
  if (!problema) return;
  console.error(`[drive] ${problema}`);
  await avisarAdmin('drive', `o acesso ao Google Drive parou: ${problema}`).catch(() => {});
}

// ============================================================
// Boot
// ============================================================
(async () => {
  try {
    await conectarMongo();
    await garantirIndices();
    await garantirIndicesApp(); // aparelhos e códigos de pareamento do app (API v1)
    await garantirIndiceVetorial(); // memória de longo prazo por significado (Atlas Vector Search, grátis no M0)
    await carregarUsoClaude(); // gasto do Claude no dia e no mês (o teto não zera a cada deploy)
    iniciarDrive();
    await carregarConhecimento().catch((e) => console.error('[conhecimento] falha ao carregar:', e.message));
    // Pré-carrega a pasta de cada pessoa (transcreve PDFs novos agora, não na primeira mensagem do dia)
    listarPerfis()
      .then((ps) => Promise.all(ps.map((p) => dossieDe(p).then((d) => console.log(`[pessoas] dossiê de ${p.nome}: ${d.length} chars`)))))
      .catch((e) => console.error('[pessoas] pré-carga falhou:', e.message));

    estado.persona = await carregarPersona().catch(() => '');
    // regras ativas do caderno de aprendizado entram no prompt de toda resposta
    const aprendizados = await carregarAprendizados().catch(() => null);
    ia.definirLicoes(aprendizados?.regras || []);
    if (aprendizados?.regras?.length) console.log(`[aprendizado] ${aprendizados.regras.length} regras ativas carregadas`);
    if (estado.persona) console.log(`[persona] carregada (${estado.persona.length} chars)`);
    estado.config = await lerConfig().catch(() => ({ apresentadoEm: {} }));
    estado.config.apresentadoEm ||= {};
    if (estado.config.nomeBot) ia.definirNomeBot(estado.config.nomeBot);
    console.log(`[config] nome: ${ia.nomeDaBot()}; grupos apresentados: ${Object.keys(estado.config.apresentadoEm).length}`);

    const salva = await carregarMemoria();
    if (salva?.mensagens) {
      estado.memoria = { dia: salva.dia, grupo: salva.grupo || GRUPO_PERMITIDO || null, mensagens: salva.mensagens, cobrancas: salva.cobrancas || {} };
      console.log(`[memoria] restaurada: ${estado.memoria.mensagens.length} mensagens de ${estado.memoria.dia}`);
      // se a data mudou enquanto o bot dormia, o dia antigo é fechado assim que o WhatsApp conectar
      normalizarNomesNaMemoria(await listarPerfis().catch(() => []));
      // registros feitos durante a conversa desse dia (dia do grupo): desde 13/10 o `dia` do registro é o LOCAL da pessoa, e a
      // ceia do Heitor às 00:30 em Sofia (18:30 aqui) tem o dia seguinte, mas é da conversa de hoje; por isso o criadoEm
      // (sem `dia` válido na memória salva, diasAnteriores lançaria no boot: aí só não sincroniza, como o refeicoesDoDia de antes)
      const d = estado.memoria.dia;
      if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
        const daConversa = (await refeicoesDosDias([diasAnteriores(d, 2)[0], d, diaSeguinte(d)]).catch(() => [])).filter((r) => registroDaConversa(r, d));
        sincronizarRefeicoesNaMemoria(daConversa);
      }
    }

    // Grupo onde ela já trabalhava antes de existir a apresentação: marca como apresentada, senão ela "chega" num grupo
    // onde já está há semanas e pede cadastro de quem já tem.
    if (!Object.keys(estado.config.apresentadoEm).length && estado.memoria.grupo && (await listarPerfis()).length) {
      estado.config = await salvarConfig({ [`apresentadoEm.${chaveGrupo(estado.memoria.grupo)}`]: new Date().toISOString() });
      estado.config.apresentadoEm ||= {};
      console.log(`[config] grupo ${estado.memoria.grupo} marcado como já apresentado (bot já ativo nele)`);
    }

    let restaurou = false;
    // Volta depois de queda de sessão (aparelho removido, QR escaneado de novo): o que foi dito no grupo nesse meio tempo
    // só chega pelo histórico do celular; a retomada separa o que era pra ela e responde pedindo desculpas pela demora.
    const retomada = criarRetomada({
      grupo: () => estado.memoria.grupo || GRUPO_PERMITIDO || '',
      meusJids,
      nomeBot: () => ia.nomeDaBot(),
      enfileirar: enfileirarResgatadas,
      enviar: (jid, texto) => enviarZap(jid, texto),
      aoAvisar: marcarDesculpaDada,
      limparMarca: async () => {
        estado.config = await salvarConfig({ desconectadoEm: null, desconectadoMotivo: null });
        estado.config.apresentadoEm ||= {};
      },
      // o período coberto fica guardado: o !resgatar (privado do admin) pede de novo o histórico desse intervalo
      aoConcluir: async ({ desdeMs, ateMs, manual }) => {
        if (manual) return;
        // religamento rápido (parear de novo de propósito pra buscar o histórico) não apaga o período guardado da queda
        if (ateMs - desdeMs < AVISO_VOLTA_MIN * 60_000 && estado.config?.ultimaRetomada?.desdeMs) return;
        estado.config = await salvarConfig({ ultimaRetomada: { desdeMs, ateMs } });
        estado.config.apresentadoEm ||= {};
      },
    });
    estado.retomada = retomada;
    await iniciarWhatsApp({
      aoMensagem: enfileirarMensagem,
      aoEntrarNoGrupo: apresentarNaFila,
      aoNovoMembro: receberNovoMembro,
      aoHistorico: (lote) => {
        retomada.aoHistorico(lote);
        // cópia do histórico do grupo por 3 dias: o !resgatar usa daqui se o resgate automático falhar (20/10)
        guardarHistoricoGrupo(estado.memoria.grupo || GRUPO_PERMITIDO, lote?.messages).then((n) => n && console.log(`[retomada] ${n} mensagem(ns) do grupo guardada(s) do histórico`)).catch(() => {});
      },
      aoHistoricoCompleto: (s) => retomada.aoHistoricoCompleto(s),
      aoConectar: async ({ foraPorMin = 0, relogada = false, desdeMs = 0 } = {}) => {
        // a janela da retomada abre ANTES de qualquer await: o histórico pode chegar segundos depois do 'open'
        retomada.aoConectar({ relogada, desdeMs });
        // presença do grupo: saber quem está digitando pra responder a refeição em partes de uma vez só
        if (estado.memoria.grupo) assinarPresenca(estado.memoria.grupo).catch(() => {});
        if (foraPorMin > 10 || relogada) avisarAdmin('reconexao', relogada ? `WhatsApp religado depois de queda de sessão em ${new Date(desdeMs).toISOString()} (${Math.round((Date.now() - desdeMs) / 60_000)} min fora). Vou resgatar do histórico o que ficou sem resposta.` : `WhatsApp voltou depois de ${foraPorMin} min desconectado (uptime do processo: ${Math.round(process.uptime() / 60)} min).`).catch(() => {});
        await garantirDiaAtual().catch((e) => console.error('[bot] erro na virada de dia:', e.message));
        if (!restaurou) {
          restaurou = true;
          await restaurarFilaPendente().catch((e) => console.error('[bot] falha ao restaurar pendentes:', e.message));
        }
      },
    });
    // Cão de guarda: 15 min sem WhatsApp com sessão válida = o processo se encerra (salvando a fila) e o Render sobe outro
    vigiarConexao({ aoReiniciar: (motivo) => encerrar(`cão de guarda: ${motivo}`, 1) });

    // Tudo que mexe na memória do dia passa pela mesma fila das mensagens: fechamento e cobrança nunca rodam no meio de uma resposta.
    // 23:59 todo dia (fuso TZ). Domingo o fecharDia também dispara o semanal.
    // 20/10: a sessão caiu 16 dias depois do último pareamento. O WhatsApp desliga os aparelhos conectados quando o celular
    // principal fica ~14 dias sem abrir o app: toda segunda o dono recebe no privado o lembrete de abrir o WhatsApp do
    // celular da bot (só sai com a bot conectada; nenhum custo de IA).
    // 04/12: sem grupo (GRUPO_DESLIGADO), o WhatsApp não é mais usado e o lembrete não sai
    if (!grupoDesligado()) cron.schedule('0 10 * * 1', () => avisarAdmin('celular-da-bot', 'lembrete semanal: abra o WhatsApp no celular da Nutri (o do eSIM) hoje, com internet. Se ele ficar uns 14 dias sem abrir, o WhatsApp desconecta a Nutri.').catch(() => {}), { timezone: TZ });
    cron.schedule('59 23 * * *', () => naFila('cron', () => fecharDia()), { timezone: TZ });
    console.log(`[cron] resumo diário agendado para 23:59 (${TZ})`);

    // A cada 10 min: alguém pulou a refeição do horário de costume? Cobra.
    cron.schedule('*/10 * * * *', () => naFila('cobranca', verificarCobrancas), { timezone: TZ });
    cron.schedule('7,22,37,52 * * * *', () => naFila('atividades', () => verificarAtividades({ lembrar })), { timezone: TZ });
    cron.schedule('30 18 * * *', () => naFila('despensa', () => perguntarValidades({ lembrar })), { timezone: TZ });
    // pensamentos particulares: fim da manhã, fim da tarde e noite, só quando há dado novo (nada vai pro grupo)
    cron.schedule('30 11,17,21 * * *', () => naFila('pensamentos', () => pensarTodos({ lembrar })), { timezone: TZ });
    console.log('[cron] pensamentos particulares às 11:30, 17:30 e 21:30 (só com dado novo)');
    // Conferência por amostragem das respostas que saíram por reserva externa (poucas por semana, em hora aleatória)
    cron.schedule('37 * * * *', () => naFila('revisao', revisarPendentes), { timezone: TZ });
    console.log('[cron] conferência por amostragem das respostas de reserva (de hora em hora, no máximo 2 por semana)');
    console.log(`[cron] cobrança de refeições a cada 10 min (atraso tolerado: ${ATRASO_COBRANCA_MIN} min)`);

    // Domingo 09:00: pesagem semanal (sem IA), a tempo do resumo da semana. Dia 1 às 08:00: relatório do mês anterior.
    cron.schedule('0 9 * * 0', () => naFila('pesagem', pedirPesagem), { timezone: TZ });
    // Notas de voz dela: segunda 08:00 abre a semana, sexta 18:00 fecha (desligáveis com !voz off)
    cron.schedule('0 8 * * 1', () => naFila('voz-segunda', () => falaProgramada('segunda')), { timezone: TZ });
    cron.schedule('0 18 * * 5', () => naFila('voz-sexta', () => falaProgramada('sexta')), { timezone: TZ });
    cron.schedule('0 12 * * 5', () => naFila('oferta-plano', oferecerPlano), { timezone: TZ });
    console.log('[cron] oferta do plano da semana que vem toda sexta 12:00 (aceite por "quero" até domingo)');
    cron.schedule('0 8 1 * *', () => naFila('mes', fecharMes), { timezone: TZ });
    console.log('[cron] pesagem todo domingo 09:00; relatório mensal dia 1 às 08:00');

    // Dia 1 de cada mês, 4h: a Nutri estuda o que saiu de novo e revisa a base de conhecimento.
    // Fora da fila de propósito: demora minutos, tem a própria guarda (estudando) e não mexe na memória do dia.
    cron.schedule('0 4 1 * *', () => estudar({ dia: agora().dia, motivo: 'revisão mensal' }).catch((e) => console.error('[conhecimento]', e.message)), { timezone: TZ });
    // Saúde da credencial do Google: se o Drive parar (bloqueio do cliente do gcloud, autorização revogada), eu quero
    // saber no mesmo dia, não quando faltar uma semana de anotações.
    cron.schedule('20 7 * * *', () => checarDrive(), { timezone: TZ });
    // Fase 7: repescagem dos arquivos das pessoas no Drive que falharam no fechamento (sem pendência, não faz nada).
    // Fora da fila: só lê o Mongo e grava no Drive, tem a própria guarda (espelhando) e nunca lança.
    cron.schedule('40 7 * * *', () => repetirPendentesDrive(), { timezone: TZ });
    console.log('[cron] revisão mensal da base de conhecimento (dia 1, 04:00); repescagem do Drive das pessoas às 07:40');
  } catch (e) {
    console.error('[boot] falha fatal:', e);
    process.exit(1);
  }
})();

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

// Render manda SIGTERM a cada deploy: salva o que está pendente e fecha as conexões em vez de morrer no meio de uma escrita.
// O cão de guarda da conexão usa o mesmo caminho com código 1 (o Render reinicia o processo que sai).
let encerrando = false;
async function encerrar(sinal, codigo = 0) {
  if (encerrando) return;
  encerrando = true;
  console.log(`[boot] ${sinal} recebido, encerrando (código ${codigo})...`);
  const limite = setTimeout(() => process.exit(codigo), 8000).unref();
  try {
    await salvarFilaPendente().catch((e) => console.error('[bot] falha ao salvar pendentes:', e.message));
    await persistirMemoria(estado.memoria).catch(() => {});
    if (diarioPendente()) await gravarDiario().catch(() => {});
    encerrarSocket();
    await fecharMongo();
  } finally {
    clearTimeout(limite);
    process.exit(codigo);
  }
}
process.on('SIGTERM', () => encerrar('SIGTERM'));
process.on('SIGINT', () => encerrar('SIGINT'));
