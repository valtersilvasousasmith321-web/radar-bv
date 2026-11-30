import cron from "node-cron";
import { log } from "./logger.js";
import { executarCicloDeColeta } from "./collector.js";
import { processarItem, processarItemMultiFonte } from "./ai/pipeline.js";
import { agruparItensPorAssunto } from "./ai/agrupador.js";
import { agendarPublicacao, publicarNoticiasAgendadas } from "./queue.js";
import { executarResumoDiario } from "./resumoDiario.js";
import { processarDicasPendentes } from "./dicas.js";
import { supervisionarEquipe } from "./ai/gerencia.js";
import { gerarRelatorioDesempenho } from "./ai/analista.js";
import { tentarAdquirirTrava, liberarTrava, verificarTravasPresas } from "./vigia.js";

/**
 * Pulsação (heartbeat) — item novo, 30/11/2026, respondendo ao pedido do
 * Valter de ter "uma coisa que se entenda" em vez de ficar adivinhando por
 * print. Antes disso, o único sinal de "o worker tá vivo" no banco era o log
 * "Iniciando pulso jornalístico", que só dispara a cada 45 min-1h30 (e pode
 * ficar horas sem disparar de madrugada) — gap grande demais pra um painel
 * de saúde confiável. Esta função grava um log leve e previsível a cada 10
 * minutos, sem depender de nenhuma outra etapa do pipeline funcionar. Se
 * esse log parar de aparecer, o worker (processo Node/pm2) morreu ou travou
 * — não é "a IA não achou notícia", é "o processo não tá rodando".
 */
async function registrarPulsacao(): Promise<void> {
  await log("info", "heartbeat", "Worker ativo", { versao: process.env.VERSAO_WORKER ?? null });
}

/**
 * Trava de execução única (mutex monitorado pelo Vigia — item 13). Evita
 * que dois pulsos jornalísticos corram ao mesmo tempo — cenário que, sem
 * essa trava, acontecia por um bug real encontrado na auditoria: dois cron
 * jobs disparando no mesmo minuto (ver histórico abaixo) podiam coletar o
 * MESMO item inédito em paralelo antes que a Trava de Silêncio tivesse
 * chance de gravar o hash no banco, gastando tokens em duplicidade e
 * podendo publicar a mesma notícia duas vezes.
 */
const NOME_TRAVA = "pulso-jornalistico";

export async function executarPulsoJornalistico(origem: string): Promise<void> {
  if (!tentarAdquirirTrava(NOME_TRAVA)) {
    await log("warning", "scheduler", `Pulso (${origem}) ignorado — já há um pulso em execução`);
    return;
  }

  try {
    await log("info", "scheduler", `Iniciando pulso jornalístico (${origem})`);

    const itensInéditos = await executarCicloDeColeta();
    if (itensInéditos.length === 0) {
      await log("info", "scheduler", "Nenhum item inédito neste pulso");
      return;
    }

    // Agrupador de Pauta (Curadoria Multi-Fonte — item novo, 22/11/2026):
    // antes de processar item a item, verifica se 2+ itens inéditos deste
    // MESMO ciclo (de fontes diferentes) são, na prática, o mesmo fato —
    // nesse caso, cruza os tópicos de todas numa única matéria mais
    // completa em vez de redigir cada um separadamente ou descartar as
    // repetidas (ver worker/src/ai/agrupador.ts). Itens que não casam com
    // nenhum outro seguem no caminho normal de sempre, sem custo extra.
    const grupos = await agruparItensPorAssunto(itensInéditos);

    // Grupos processados em série (não em paralelo) para não estourar rate
    // limit das APIs de IA gratuitas/baratas.
    for (const grupo of grupos) {
      try {
        if (grupo.length === 1) {
          const item = grupo[0];
          const resultado = await processarItem(item);
          if (resultado) {
            await agendarPublicacao(resultado, item.fonteId, item.hash);
          }
        } else {
          const resultado = await processarItemMultiFonte(grupo);
          if (resultado && resultado.fontesCruzadas && resultado.fontesCruzadas.length > 0) {
            const principal = resultado.fontesCruzadas[0];
            await agendarPublicacao(resultado, principal.fonteId, principal.hash);
          }
        }
      } catch (err: any) {
        // Isolamento também no nível do grupo: um erro inesperado em 1 item
        // (ou grupo) não interrompe o processamento dos demais do ciclo.
        await log("error", "scheduler", "Erro inesperado ao processar item/grupo — pulando para o próximo", {
          urls: grupo.map((item) => item.url),
          erro: String(err?.message ?? err),
        });
      }
    }

    await log("info", "scheduler", `Pulso jornalístico (${origem}) concluído: ${itensInéditos.length} itens processados`);
  } finally {
    liberarTrava(NOME_TRAVA);
  }
}

/**
 * Gera a lista exata de horários "HH:MM" entre `inicioMin` e `fimMin`
 * (minutos desde 00:00), avançando de `passoMin` em `passoMin` a partir
 * de `inicioMin`. Determinístico — nada de módulo rodando a cada tick.
 */
function gerarHorarios(inicioMin: number, fimMin: number, passoMin: number): string[] {
  const horarios: string[] = [];
  for (let m = inicioMin; m <= fimMin; m += passoMin) {
    const h = Math.floor(m / 60);
    const min = m % 60;
    horarios.push(`${min} ${h} * * *`);
  }
  return horarios;
}

/**
 * Cron Dinâmico (Regra de Ouro — item 1):
 * - a cada 45 min entre 07h00 e 18h30
 * - a cada 1h30 entre 18h31 e 23h00
 * - 1 única vez às 05h30 da madrugada
 *
 * IMPORTANTE (correção de auditoria): a primeira versão deste scheduler
 * usava dois cron jobs sobrepostos pra tentar cobrir a janela diurna (um
 * disparando nos minutos 0 e 45 de cada hora, outro a cada quarto de hora
 * com checagem de módulo). Isso fazia o pulso disparar em dobro em vários
 * horários (ex: 7:00, 7:45) e disparar pulsos extras fora da cadência
 * pedida (ex: 8:00, 8:45, 9:00). A correção abaixo gera os horários
 * exatos uma única vez — sem módulo, sem sobreposição — e cada horário
 * tem exatamente 1 cron job.
 */
export function iniciarCronDinamico(): void {
  const TZ = process.env.TZ ?? "America/Boa_Vista";

  // Pulso diurno: 07:00 até 18:30 (inclusive), de 45 em 45 min.
  // Resultado: 07:00, 07:45, 08:30, 09:15, 10:00, 10:45, 11:30, 12:15,
  //            13:00, 13:45, 14:30, 15:15, 16:00, 16:45, 17:30, 18:15
  const horariosDiurnos = gerarHorarios(7 * 60, 18 * 60 + 30, 45);
  for (const horario of horariosDiurnos) {
    cron.schedule(horario, () => executarPulsoJornalistico("diurno-45min"), { timezone: TZ });
  }

  // Pulso noturno: a cada 1h30 entre 18h31 e 23h00 -> 18:45, 20:15, 21:45, 23:00
  for (const horario of ["45 18 * * *", "15 20 * * *", "45 21 * * *", "0 23 * * *"]) {
    cron.schedule(horario, () => executarPulsoJornalistico("noturno-1h30"), { timezone: TZ });
  }

  // Pesquisador da madrugada (item 4 do plano): a janela de 23h01 a 06h59
  // era a única parte do dia sem nenhum pulso (baixo movimento de notícia,
  // mas não ZERO — acidente, ocorrência policial, resultado de jogo à noite
  // etc. ainda acontecem). Em vez de deixar o portal parado até o pulso
  // diurno das 07h00, roda o MESMO pulso jornalístico de sempre (coleta ->
  // triagem -> redação -> Fila de Gotejamento) a cada 1h30, igual ao
  // noturno — sem código novo, só mais pulsos. O resultado cai como
  // "agendado" (nunca publica fora de hora): já fica apurado e redigido,
  // pronto na fila pra sair espaçado assim que o dia começa, em vez de
  // competir por tempo/cota de IA com o primeiro pulso diurno das 07h00.
  for (const horario of ["30 23 * * *", "0 1 * * *", "30 2 * * *", "0 4 * * *", "30 5 * * *"]) {
    cron.schedule(horario, () => executarPulsoJornalistico("madrugada-baixo-movimento"), { timezone: TZ });
  }

  // Fila de Gotejamento: verifica a cada 1 minuto se há notícia agendada
  // para publicar agora. Operação leve, sem custo de IA.
  cron.schedule("* * * * *", () => publicarNoticiasAgendadas(), { timezone: TZ });

  // Pulsação (heartbeat — item novo, 30/11/2026): a cada 10 minutos, grava
  // um log simples pra dar ao Painel do Administrador um sinal confiável e
  // frequente de "o worker tá rodando", independente de ter saído notícia
  // ou não. Ver doc da função pra detalhe do porquê.
  cron.schedule("*/10 * * * *", () => registrarPulsacao(), { timezone: TZ });

  // Resumo diário (Fase 3 — Automação WhatsApp): 1x por dia, às 08h00,
  // consolida as notícias das últimas 24h num único disparo pros destinos
  // marcados como `resumo_diario = true`. Dedupe por dia fica a cargo do
  // Supabase (constraint unique), então mesmo com restart não duplica.
  cron.schedule("0 8 * * *", () => executarResumoDiario(), { timezone: TZ });

  // Pesquisadores por área, frente B (item 3 — Denúncias/dicas via WhatsApp):
  // a cada 15 minutos, tenta transformar dicas pendentes de moradores em
  // rascunho de notícia. Não precisa ser tão frequente quanto a Fila de
  // Gotejamento — dica de morador não é "ao vivo" como uma matéria agendada,
  // e sempre vai pra revisão humana antes de qualquer publicação.
  cron.schedule("*/15 * * * *", () => processarDicasPendentes(), { timezone: TZ });

  // Gerência/RH geral (item 12 — supervisão da equipe de IA): de hora em
  // hora, confere se a bancada inteira de IA parou de resolver itens ou se
  // algum provedor está com cooldown escalado (cota diária provavelmente
  // esgotada) — só loga quando há algo a reportar, pra manter o sistema
  // autossuficiente sem precisar de ninguém vigiando 24h.
  cron.schedule("20 * * * *", () => supervisionarEquipe(), { timezone: TZ });

  // Consertador/Vigia (item 13 — Serviços Gerais): a cada 5 minutos, checa
  // se alguma trava (pulso jornalístico, publicação, dicas) ficou presa
  // além do razoável — sinal de processo travado por um erro que escapou
  // do try/catch — e destrava sozinho, sem precisar reiniciar o worker.
  cron.schedule("*/5 * * * *", () => verificarTravasPresas(), { timezone: TZ });

  // Analista de Desempenho/Estratégia (item 15): toda segunda às 08h10,
  // gera o relatório semanal de desempenho real do portal (visualizações
  // por editoria, CTR de banners) — alimenta o futuro Painel do
  // Administrador (item 22).
  cron.schedule("10 8 * * 1", () => gerarRelatorioDesempenho(), { timezone: TZ });

  log("info", "scheduler", "Cron Dinâmico iniciado com sucesso", {
    timezone: TZ,
    horariosDiurnos: horariosDiurnos.length,
  });
}
