// 09/11 (pedido do dono): no máximo 2 falas espontâneas seguidas sem ninguém responder; a conversa no privado entra na
// memória do dia marcada como privada; !comandos e links da SEFAZ no privado continuam no caminho antigo.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:1/teste';
process.env.ADMIN_JID ||= '5500000000001@s.whatsapp.net';
const { estado, conversaPrivada } = await import('../estado.js');
const ch = await import('../chamadas.js');
const { lembrar } = await import('../dia.js');
const { conversaNoPrivado } = await import('../mensagens.js');

const gravados = [];
ch._usarPersistencia(async (v) => gravados.push(v));

test('chamadas: duas falas sem resposta e ela para; qualquer mensagem de gente libera de novo', async () => {
  estado.config = { apresentadoEm: {} };
  assert.equal(ch.LIMITE_CHAMADAS, 2);
  assert.equal(ch.podeChamar('cobrança'), true);
  ch.contarChamada('cobrança');
  assert.equal(ch.podeChamar('intervenção'), true);
  ch.contarChamada('intervenção');
  assert.equal(ch.chamadasSemResposta(), 2);
  assert.equal(ch.podeChamar('cobrança'), false, 'terceira chamada seguida não sai');
  assert.equal(ch.podeChamar('pesagem de domingo'), false, 'vale pra qualquer fala espontânea');
  ch.alguemFalou();
  assert.equal(ch.chamadasSemResposta(), 0);
  assert.equal(ch.podeChamar('cobrança'), true, 'depois que alguém mandou algo, as 2 voltam a valer');
  await new Promise((ok) => setImmediate(ok)); // a gravação no Mongo é assíncrona
  assert.deepEqual(gravados.at(-1), { n: 0, ultima: null, tipo: null }, 'o zero também vai pro Mongo');
});

test('chamadas: o contador vem do config (Mongo) carregado no boot, então deploy não zera a conta', () => {
  estado.config = { apresentadoEm: {}, chamadasSemResposta: { n: 2, ultima: '2026-11-07T15:00:00.000Z', tipo: 'cobrança' } };
  assert.equal(ch.podeChamar('cobrança'), false);
  const antes = gravados.length;
  estado.config.chamadasSemResposta = { n: 0 };
  ch.alguemFalou();
  assert.equal(gravados.length, antes, 'já zerado: não grava de novo a cada mensagem');
});

test('memória do dia: o que vem do privado fica marcado; o do grupo não', async () => {
  estado.memoria = { dia: '2026-11-09', grupo: '1@g.us', mensagens: [], cobrancas: {} };
  await lembrar({ hora: '10:00', jid: 'a', nome: 'Lucas', texto: 'no grupo', tipo: 'texto' });
  await conversaPrivada.run(true, () => lembrar({ hora: '10:05', jid: 'a', nome: 'Lucas', texto: 'almocei arroz e frango', tipo: 'texto' }));
  const [g, p] = estado.memoria.mensagens;
  assert.equal(g.privado, undefined);
  assert.equal(p.privado, true);
  assert.equal(p.texto, 'almocei arroz e frango');
});

test('privado: !comando, link e mensagem do próprio bot ficam no caminho antigo (antes de qualquer consulta ao banco)', async () => {
  const msg = (texto, extra = {}) => ({ key: { remoteJid: process.env.ADMIN_JID, fromMe: false, id: 'x', ...extra }, message: { conversation: texto } });
  assert.equal(await conversaNoPrivado(msg('!status')), false);
  assert.equal(await conversaNoPrivado(msg('https://sat.sef.sc.gov.br/nfce/consulta?p=123')), false);
  assert.equal(await conversaNoPrivado(msg('almocei', { fromMe: true })), false);
});
