// chamadas.js - Teto de mensagens espontâneas no grupo sem ninguém responder (pedido do dono em 09/11: o grupo ficou 3 dias
// quieto e ela seguiu cobrando todo dia). Toda fala que ela puxa sozinha (cobrança de refeição, intervenção proativa,
// pesagem de domingo, áudio de segunda/sexta, "teve vôlei?", "comprou algo?", validade da despensa) conta uma chamada.
// Com CHAMADAS_SEM_RESPOSTA_MAX (2) chamadas seguidas sem nenhuma mensagem de gente, ela para de puxar assunto e só volta
// depois que alguém mandar qualquer coisa (no grupo ou no privado dela). Resumo do dia/semana/mês e respostas não contam.
// O contador fica em config.chamadasSemResposta (Mongo): deploy e reinício não zeram a conta.
import { estado } from './estado.js';

export const LIMITE_CHAMADAS = Number(process.env.CHAMADAS_SEM_RESPOSTA_MAX) || 2;

let persistir = async (valor) => {
  const { salvarConfig } = await import('./mongo.js');
  await salvarConfig({ chamadasSemResposta: valor });
};
/** Troca a gravação (teste). */
export function _usarPersistencia(fn) {
  persistir = fn;
}
const gravar = (valor) => {
  estado.config ||= {};
  estado.config.chamadasSemResposta = valor;
  Promise.resolve()
    .then(() => persistir(valor))
    .catch((e) => {
      if (!/conectarMongo/.test(String(e?.message))) console.warn('[chamadas] contador não foi pro Mongo:', e?.message || e);
    });
};

/** Quantas chamadas seguidas ela fez sem ninguém mandar nada. */
export const chamadasSemResposta = () => Number(estado.config?.chamadasSemResposta?.n) || 0;

/** Pode puxar assunto agora? Loga o motivo quando não pode. */
export function podeChamar(tipo) {
  // sem grupo (04/12): nenhuma fala espontânea, e nenhuma chamada de IA gasta pra redigir uma
  if (/^(1|true|sim|on)$/i.test(String(process.env.GRUPO_DESLIGADO || '').trim())) return false;
  const n = chamadasSemResposta();
  if (n < LIMITE_CHAMADAS) return true;
  console.log(`[chamadas] ${tipo}: não falo (${n} chamadas seguidas sem resposta, a última em ${estado.config.chamadasSemResposta.ultima || '?'}); espero alguém mandar algo`);
  return false;
}

/** Ela acabou de mandar uma fala espontânea no grupo. */
export function contarChamada(tipo) {
  const v = { n: chamadasSemResposta() + 1, ultima: new Date().toISOString(), tipo };
  gravar(v);
  console.log(`[chamadas] ${tipo}: chamada ${v.n}/${LIMITE_CHAMADAS} sem resposta`);
}

/** Alguém (gente, não ela) mandou alguma coisa: as chamadas voltam a valer. */
export function alguemFalou() {
  if (!chamadasSemResposta()) return;
  gravar({ n: 0, ultima: null, tipo: null });
}
