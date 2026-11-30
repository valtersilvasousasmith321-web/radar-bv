import "server-only";
import { supabaseAdmin } from "./supabase-admin";
import type {
  Banner,
  Dica,
  DestinoWhatsApp,
  FonteMonitorada,
  FotoBanco,
  Noticia,
  Reclamacao,
  RelatorioRedacao,
  StatusNoticia,
  StatusReclamacao,
  TipoRelatorioRedacao,
} from "./admin-types";

export type StatusSaudeWorker = "ativo" | "atencao" | "parado";

export interface SaudeDoSistema {
  status: StatusSaudeWorker;
  motivo: string;
  ultimaPulsacaoEm: string | null;
  minutosDesdeUltimaPulsacao: number | null;
  ultimoPulsoJornalisticoEm: string | null;
  noticiasUltimas24h: number;
  noticiasUltimas48h: number;
  errosUltimas24h: number;
}

/**
 * Saúde do Sistema (item novo, 30/11/2026) — resposta direta ao pedido do
 * Valter: "construa a nossa ferramenta que nós precisamos... uma coisa que
 * se entenda", em vez de ele ter que mandar print da área de administrador
 * pra gente adivinhar o que está acontecendo.
 *
 * A pulsação (heartbeat, gravada a cada 10 min pelo worker — ver
 * scheduler.ts) é o sinal mais confiável de "o processo Node/pm2 tá vivo",
 * independente de ter saído notícia ou não. Se ela parar, o processo
 * morreu/travou — isso é diferente de "o processo tá rodando mas não
 * encontrou notícia nova", que é medido pelas contagens de 24h/48h.
 *
 * Por isso o status é calculado em camadas, da causa mais grave pra mais
 * branda:
 *   1. Nunca houve pulsação (worker nunca rodou essa versão, ou nunca rodou)
 *      -> "parado"
 *   2. Pulsação parou de chegar (> 25 min, margem sobre o intervalo de 10
 *      min) -> "parado" — processo caiu, travou, ou notebook dormiu/desligou
 *   3. Pulsação em dia mas zero notícia publicada/agendada em 48h -> "atencao"
 *      — processo vivo, mas algo na esteira de coleta/triagem/redação parou
 *      de produzir (ex: todos provedores de IA sem cota, fonte quebrada)
 *   4. Caso contrário -> "ativo"
 */
function calcularSaudeDoSistema(params: {
  ultimaPulsacaoEm: string | null;
  ultimoPulsoJornalisticoEm: string | null;
  noticiasUltimas24h: number;
  noticiasUltimas48h: number;
  errosUltimas24h: number;
}): SaudeDoSistema {
  const { ultimaPulsacaoEm, ultimoPulsoJornalisticoEm, noticiasUltimas24h, noticiasUltimas48h, errosUltimas24h } = params;

  const minutosDesdeUltimaPulsacao = ultimaPulsacaoEm
    ? Math.round((Date.now() - new Date(ultimaPulsacaoEm).getTime()) / 60000)
    : null;

  let status: StatusSaudeWorker;
  let motivo: string;

  if (minutosDesdeUltimaPulsacao === null) {
    status = "parado";
    motivo = "Nenhuma pulsação registrada ainda — o worker com a versão nova (heartbeat) pode não ter sido reiniciado (git pull + pm2 restart all).";
  } else if (minutosDesdeUltimaPulsacao > 25) {
    status = "parado";
    const horas = Math.floor(minutosDesdeUltimaPulsacao / 60);
    const tempo = horas >= 1 ? `${horas}h${minutosDesdeUltimaPulsacao % 60}min` : `${minutosDesdeUltimaPulsacao}min`;
    motivo = `Sem sinal do worker há ${tempo} — o processo provavelmente parou (notebook desligado/dormindo, pm2 caído, ou travado). Rode "pm2 status" e "pm2 logs" no notebook.`;
  } else if (noticiasUltimas48h === 0) {
    status = "atencao";
    motivo = "O worker está rodando (pulsação em dia), mas nenhuma notícia foi publicada ou agendada nas últimas 48h — algo na coleta, triagem ou redação pode estar falhando silenciosamente.";
  } else if (errosUltimas24h > 0) {
    status = "atencao";
    motivo = `O worker está ativo e produzindo notícias, mas registrou ${errosUltimas24h} erro(s)/crítico(s) nas últimas 24h — vale checar os logs recentes abaixo.`;
  } else {
    status = "ativo";
    motivo = "Worker rodando normalmente, com notícias recentes e sem erros nas últimas 24h.";
  }

  return {
    status,
    motivo,
    ultimaPulsacaoEm,
    minutosDesdeUltimaPulsacao,
    ultimoPulsoJornalisticoEm,
    noticiasUltimas24h,
    noticiasUltimas48h,
    errosUltimas24h,
  };
}

export async function obterResumoDashboard() {
  const db = supabaseAdmin();

  const agora = new Date();
  const ha24h = new Date(agora.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const ha48h = new Date(agora.getTime() - 48 * 60 * 60 * 1000).toISOString();

  const [
    { count: publicadas },
    { count: agendadas },
    { count: rascunhos },
    { count: reclamacoesPendentes },
    { count: perguntasPendentes },
    { data: fontesComErro },
    { data: logsRecentes },
    { data: ultimaPulsacao },
    { data: ultimoPulsoJornalistico },
    { count: noticiasUltimas24h },
    { count: noticiasUltimas48h },
    { count: errosUltimas24h },
  ] = await Promise.all([
    db.from("noticias").select("id", { count: "exact", head: true }).eq("status", "publicado"),
    db.from("noticias").select("id", { count: "exact", head: true }).eq("status", "agendado"),
    db.from("noticias").select("id", { count: "exact", head: true }).eq("status", "rascunho"),
    db.from("reclamacoes_ouvidoria").select("id", { count: "exact", head: true }).eq("status", "pendente"),
    db.from("relatorios_redacao").select("id", { count: "exact", head: true }).eq("tipo", "pergunta").neq("status", "respondido"),
    db.from("fontes_monitoradas").select("id, nome, erros_consecutivos, ultimo_erro").gt("erros_consecutivos", 0).order("erros_consecutivos", { ascending: false }),
    db.from("logs_sistema").select("id, nivel, origem, mensagem, criado_em").order("criado_em", { ascending: false }).limit(15),
    db.from("logs_sistema").select("criado_em").eq("origem", "heartbeat").order("criado_em", { ascending: false }).limit(1).maybeSingle(),
    db.from("logs_sistema").select("criado_em").eq("origem", "scheduler").ilike("mensagem", "Iniciando pulso jornalístico%").order("criado_em", { ascending: false }).limit(1).maybeSingle(),
    db.from("noticias").select("id", { count: "exact", head: true }).gte("criado_em", ha24h),
    db.from("noticias").select("id", { count: "exact", head: true }).gte("criado_em", ha48h),
    db.from("logs_sistema").select("id", { count: "exact", head: true }).in("nivel", ["error", "critico"]).gte("criado_em", ha24h),
  ]);

  const saude = calcularSaudeDoSistema({
    ultimaPulsacaoEm: ultimaPulsacao?.criado_em ?? null,
    ultimoPulsoJornalisticoEm: ultimoPulsoJornalistico?.criado_em ?? null,
    noticiasUltimas24h: noticiasUltimas24h ?? 0,
    noticiasUltimas48h: noticiasUltimas48h ?? 0,
    errosUltimas24h: errosUltimas24h ?? 0,
  });

  return {
    publicadas: publicadas ?? 0,
    agendadas: agendadas ?? 0,
    rascunhos: rascunhos ?? 0,
    reclamacoesPendentes: reclamacoesPendentes ?? 0,
    perguntasPendentes: perguntasPendentes ?? 0,
    fontesComErro: fontesComErro ?? [],
    logsRecentes: logsRecentes ?? [],
    saude,
  };
}

export async function listarNoticias(filtroStatus?: StatusNoticia): Promise<Noticia[]> {
  const db = supabaseAdmin();
  let query = db.from("noticias").select("*").order("criado_em", { ascending: false }).limit(100);
  if (filtroStatus) query = query.eq("status", filtroStatus);
  const { data, error } = await query;
  if (error) throw new Error(`Falha ao listar notícias: ${error.message}`);
  return (data ?? []) as Noticia[];
}

export async function obterNoticiaPorId(id: string): Promise<Noticia | null> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("noticias").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(`Falha ao buscar notícia: ${error.message}`);
  return (data as Noticia) ?? null;
}

export async function listarFontes(): Promise<FonteMonitorada[]> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("fontes_monitoradas").select("*").order("criado_em", { ascending: false });
  if (error) throw new Error(`Falha ao listar fontes: ${error.message}`);
  return (data ?? []) as FonteMonitorada[];
}

export async function listarFotos(): Promise<FotoBanco[]> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("banco_fotos").select("*").order("criado_em", { ascending: false }).limit(200);
  if (error) throw new Error(`Falha ao listar fotos: ${error.message}`);
  return (data ?? []) as FotoBanco[];
}

export async function obterFotoPorId(id: string): Promise<FotoBanco | null> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("banco_fotos").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(`Falha ao buscar foto: ${error.message}`);
  return (data as FotoBanco) ?? null;
}

export async function listarBanners(): Promise<Banner[]> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("banners_publicidade").select("*").order("criado_em", { ascending: false });
  if (error) throw new Error(`Falha ao listar banners: ${error.message}`);
  return (data ?? []) as Banner[];
}

export async function listarDestinosWhatsApp(): Promise<DestinoWhatsApp[]> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("destinos_whatsapp").select("*").order("criado_em", { ascending: false });
  if (error) throw new Error(`Falha ao listar destinos de WhatsApp: ${error.message}`);
  return (data ?? []) as DestinoWhatsApp[];
}

export async function listarDicas(): Promise<Dica[]> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("dicas_bairro").select("*").order("criado_em", { ascending: false }).limit(100);
  if (error) throw new Error(`Falha ao listar dicas de moradores: ${error.message}`);
  return (data ?? []) as Dica[];
}

export async function listarReclamacoes(filtroStatus?: StatusReclamacao): Promise<Reclamacao[]> {
  const db = supabaseAdmin();
  let query = db.from("reclamacoes_ouvidoria").select("*").order("criado_em", { ascending: false }).limit(100);
  if (filtroStatus) query = query.eq("status", filtroStatus);
  const { data, error } = await query;
  if (error) throw new Error(`Falha ao listar reclamações da ouvidoria: ${error.message}`);
  return (data ?? []) as Reclamacao[];
}

/**
 * Painel do Administrador / Central de Transparência (item 22). `filtroTipo`
 * deixa a aba "Perguntas" mostrar só o que precisa de decisão do Valter; sem
 * filtro, mostra tudo (informes + perguntas) em ordem cronológica reversa —
 * igual uma caixa de entrada.
 */
export async function listarRelatorios(filtroTipo?: TipoRelatorioRedacao): Promise<RelatorioRedacao[]> {
  const db = supabaseAdmin();
  let query = db.from("relatorios_redacao").select("*").order("criado_em", { ascending: false }).limit(150);
  if (filtroTipo) query = query.eq("tipo", filtroTipo);
  const { data, error } = await query;
  if (error) throw new Error(`Falha ao listar relatórios da redação de IA: ${error.message}`);
  return (data ?? []) as RelatorioRedacao[];
}
