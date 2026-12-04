// 04/12 (o grupo acabou; o dono conversa pelo Muse): conector MCP, captura dos envios e grupo desligado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:1/teste';
const { autorizarMcp, criarServidorMcp, rodarComando, slotDe } = await import('../mcp.js');
const { enviar, enviarImagem, capturarEnvios } = await import('../whatsapp.js');
const ch = await import('../chamadas.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');

const comEnv = async (vars, fn) => {
  const antes = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(antes)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

test('autorização: sem MCP_TOKEN o conector fica desligado; token errado, curto ou ausente é negado', () => {
  const t = 'x'.repeat(40);
  assert.equal(autorizarMcp({ authorization: `Bearer ${t}` }, ''), 'sem-token');
  assert.equal(autorizarMcp({ authorization: 'Bearer abc' }, 'curto'), 'sem-token', 'token de menos de 16 caracteres não liga o conector');
  assert.equal(autorizarMcp({ authorization: `Bearer ${t}` }, t), 'ok');
  assert.equal(autorizarMcp({ 'x-api-key': t }, t), 'ok');
  assert.equal(autorizarMcp({ authorization: `Bearer ${t}y` }, t), 'negado');
  assert.equal(autorizarMcp({}, t), 'negado');
  assert.equal(autorizarMcp({ authorization: t }, t), 'negado', 'sem o "Bearer " não vale');
});

test('captura: dentro de capturarEnvios nada vai pro WhatsApp (nem precisa estar conectado) e o texto volta', async () => {
  const saida = await capturarEnvios(async () => {
    await enviar('muse@mcp', 'Seu dia: 2.300 kcal\nATUALIZAR: {"peso_kg": 78}');
    await enviarImagem('muse@mcp', Buffer.from('png'), 'gráfico');
  });
  assert.equal(saida.length, 2);
  assert.equal(saida[0].tipo, 'texto');
  assert.match(saida[0].texto, /2\.300 kcal/);
  assert.doesNotMatch(saida[0].texto, /ATUALIZAR/, 'a linha técnica não volta');
  assert.equal(saida[1].tipo, 'imagem');
});

test('grupo desligado: mensagem pro grupo não sai (sem erro mesmo desconectado); privado continua exigindo o WhatsApp', async () => {
  await comEnv({ GRUPO_DESLIGADO: '1' }, async () => {
    const r = await enviar('120363430197980778@g.us', 'cadê o almoço?');
    assert.equal(r.desligado, true);
    await assert.rejects(enviar('5548999999999@s.whatsapp.net', 'oi'), /não conectado/);
    assert.equal(ch.podeChamar('cobrança'), false, 'nenhuma fala espontânea é nem redigida');
  });
  await assert.rejects(enviar('120363430197980778@g.us', 'oi'), /não conectado/, 'sem a chave, volta ao normal');
});

test('rodarComando: devolve o que o comando teria mandado; comando desconhecido vira aviso', async () => {
  const perfil = { nome: 'Lucas', jids: ['1@s.whatsapp.net'], onboarded: true };
  const tratar = async ({ texto, jidGrupo }) => {
    if (texto !== '!hoje') return false;
    await enviar(jidGrupo, '📊 *Seu dia*: 1.800 kcal');
    return true;
  };
  const r = await rodarComando('!hoje', { perfil, tratar });
  assert.equal(r.content[0].text, '📊 *Seu dia*: 1.800 kcal');
  const n = await rodarComando('!xyz', { perfil, tratar });
  assert.match(n.content[0].text, /não reconhecido/);
});

test('slot da refeição: o tipo dito vence a hora; sem tipo, a hora decide', () => {
  assert.equal(slotDe('almoço', '16:00'), 'almoco');
  assert.equal(slotDe('jantar', '12:00'), 'jantar');
  assert.equal(slotDe(undefined, '12:30'), 'almoco');
  assert.equal(slotDe(undefined, '20:30'), 'jantar');
});

test('ponta a ponta pelo protocolo MCP: lista as ferramentas e calcula a TACO (cliente oficial do SDK)', async () => {
  const comandos = [];
  const app = express();
  app.post('/mcp', express.json(), async (req, res) => {
    const s = criarServidorMcp({ comando: async (linha) => (comandos.push(linha), { content: [{ type: 'text', text: `rodou ${linha}` }] }) });
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => (t.close(), s.close()));
    await s.connect(t);
    await t.handleRequest(req, res, req.body);
  });
  const srv = app.listen(0);
  try {
    const url = new URL(`http://127.0.0.1:${srv.address().port}/mcp`);
    const cli = new Client({ name: 'teste', version: '1.0.0' });
    await cli.connect(new StreamableHTTPClientTransport(url));
    const { tools } = await cli.listTools();
    const nomes = tools.map((t) => t.name).sort();
    for (const n of ['hoje', 'progresso', 'treino', 'registrar_refeicao', 'registrar_peso', 'registrar_agua_alcool', 'estimar_taco', 'apagar_refeicao', 'despensa', 'grafico']) assert.ok(nomes.includes(n), n);
    const taco = await cli.callTool({ name: 'estimar_taco', arguments: { texto: '200 g de arroz branco e 2 ovos' } });
    assert.match(taco.content[0].text, /kcal/);
    assert.match(taco.content[0].text, /TACO/);
    await cli.callTool({ name: 'despensa', arguments: { acao: 'limpar' } });
    await cli.callTool({ name: 'despensa', arguments: { acao: 'add 2 kg arroz' } });
    await cli.callTool({ name: 'registrar_refeicao', arguments: { descricao: '2 ovos mexidos', tipo: 'café' } });
    assert.deepEqual(comandos, ['!despensa', '!despensa add 2 kg arroz', '!refeicao café 2 ovos mexidos'], '"limpar" nunca chega no comando; refeição sem kcal vai pro !refeicao');
    await cli.close();
  } finally {
    srv.close();
  }
});
