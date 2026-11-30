/**
 * Correção RETROATIVA da Trava de Atualidade (30/11/2026, pedido direto de
 * Valter: "ela pega a notícia de 2, 3 dias atrás e bota como foi de hoje").
 *
 * A Trava de Atualidade nova (collector.ts, estaDesatualizado) só passou a
 * existir a partir do commit b3a37a4 — e só compara a data que o worker JÁ
 * TINHA capturado da fonte (`item.publicadoEm`), que nunca era gravada no
 * banco antes disso. Ou seja: pra tudo que foi coletado ANTES dessa trava
 * entrar no ar, não existe registro de qual era a data original da fonte —
 * não dá pra saber com certeza, só pelo banco, o que estava velho.
 *
 * Esse script tampa esse buraco especificamente pra JANELA DE RISCO real:
 * o período entre o worker voltar da parada de ~39h (reiniciado por Valter
 * hoje por volta de 14h) e a Trava de Atualidade entrar no ar (reiniciado
 * de novo por volta de 19h36, já com o código novo). Nessa janela, o feed
 * tinha dias de itens acumulados e nenhuma trava os barrava ainda — é
 * exatamente o cenário que gerou a reclamação.
 *
 * Pra cada notícia agendada/publicada criada nessa janela, busca a página
 * de origem (fonte_url_original) de novo e procura uma data de publicação
 * nos lugares mais comuns onde sites de notícia a colocam (meta tags
 * article:published_time/og:..., <time datetime>, JSON-LD "datePublished").
 * Isso é mais frágil que ter guardado a data no momento da coleta original
 * (a página pode ter mudado, o site pode não informar data em lugar
 * nenhum), então:
 *
 *   - "agendado" (ainda não foi ao ar): se achar data e ela for velha
 *     (> 60h), tira da fila de publicação (status -> "rascunho") — mesmo
 *     critério da Trava de Atualidade em tempo real. Sem risco: ninguém
 *     tinha visto no site ainda.
 *   - "publicado" (já está no ar): NUNCA despublica sozinho — isso exigiria
 *     ter 100% de certeza, e uma raspagem de página alheia pode falhar ou
 *     interpretar errado. Em vez disso, registra um alerta pro Valter (na
 *     Central de Transparência, /admin/redacao-ia) com a notícia e a data
 *     encontrada, pra ELE decidir se tira do ar ou deixa. Uma notícia já
 *     publicada, mesmo com a data da fonte errada, não é tão grave quanto
 *     uma decisão automática errada de tirar algo do ar sem necessidade.
 *
 * Sem data encontrada na página (fonte sem metadado de data, ou página
 * fora do ar): não mexe — não dá pra concluir nada, então não arrisca.
 *
 * Rodar manualmente (uma vez, pra limpar essa janela específica):
 *
 *   npm run corrigir-atualidade
 */
import { existsSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import dotenv from "dotenv";
import fetch from "node-fetch";

// __dirname (não import.meta.url) porque o projeto compila pra CommonJS.
const diretorioDoScript = __dirname;
const candidatosEnv = [
  path.resolve(diretorioDoScript, "../../.env"), // worker/.env
  path.resolve(diretorioDoScript, "../../../.env"), // raiz do projeto — onde o Valter guarda o .env de verdade
  path.resolve(process.cwd(), ".env"), // fallback: pasta de onde o comando foi rodado
];
for (const candidato of candidatosEnv) {
  if (existsSync(candidato)) dotenv.config({ path: candidato });
}

// Janela de risco real: do restart que trouxe o worker de volta (~14h de
// 30/11) até o restart que já subiu com a Trava de Atualidade (~19h36 de
// 30/11) — com uma folga de 30 min pra cada lado. Ajuste aqui se descobrir
// que a janela foi maior.
const JANELA_INICIO = "2026-11-30T17:30:00.000Z"; // 13h30 em America/Manaus (UTC-4)
const JANELA_FIM = "2026-11-30T23:45:00.000Z"; // 19h45 em America/Manaus (UTC-4)

const LIMITE_IDADE_HORAS = 60; // mesmo limite da Trava de Atualidade em tempo real

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const agenteTlsPermissivo = new https.Agent({
  rejectUnauthorized: false,
  minVersion: "TLSv1",
  servername: "",
});

const PADROES_DATA: RegExp[] = [
  /<meta[^>]+(?:property|name)=["'](?:article:published_time|og:article:published_time)["'][^>]+content=["']([^"']+)["']/i,
  /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|og:article:published_time)["']/i,
  /"datePublished"\s*:\s*"([^"]+)"/i,
  /<time[^>]+datetime=["']([^"']+)["']/i,
];

async function buscarDataDeOrigem(url: string): Promise<string | null> {
  const resposta = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
    agent: url.startsWith("https:") ? agenteTlsPermissivo : undefined,
  });
  if (!resposta.ok) throw new Error(`HTTP ${resposta.status}`);
  const html = await resposta.text();

  for (const padrao of PADROES_DATA) {
    const match = html.match(padrao);
    if (match?.[1]) {
      const data = new Date(match[1]);
      if (!Number.isNaN(data.getTime())) return data.toISOString();
    }
  }
  return null;
}

function dormir(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface NoticiaRevisar {
  id: string;
  titulo: string;
  status: string;
  fonte_url_original: string;
  criado_em: string;
}

async function main(): Promise<void> {
  const { supabase } = await import("../db.js");
  const { log } = await import("../logger.js");
  const { informar } = await import("../relatorios.js");

  console.log(`Correção retroativa da Trava de Atualidade — janela ${JANELA_INICIO} a ${JANELA_FIM}...\n`);

  const { data: noticias, error } = await supabase
    .from("noticias")
    .select("id, titulo, status, fonte_url_original, criado_em")
    .in("status", ["agendado", "publicado"])
    .gte("criado_em", JANELA_INICIO)
    .lte("criado_em", JANELA_FIM)
    .returns<NoticiaRevisar[]>();

  if (error) {
    console.error("Erro ao buscar notícias:", error.message);
    process.exitCode = 1;
    return;
  }

  if (!noticias || noticias.length === 0) {
    console.log("Nenhuma notícia encontrada nessa janela. Nada a revisar.");
    return;
  }

  console.log(`${noticias.length} notícia(s) na janela de risco. Revisitando a fonte de cada uma...\n`);

  let verificadas = 0;
  let desatualizadasAgendadas = 0;
  let desatualizadasPublicadas = 0;
  let semDataEncontrada = 0;

  for (const noticia of noticias) {
    verificadas++;
    console.log(`→ [${noticia.status}] "${noticia.titulo}"`);

    let dataEncontrada: string | null;
    try {
      dataEncontrada = await buscarDataDeOrigem(noticia.fonte_url_original);
    } catch (err: any) {
      console.log(`  ✗ Não deu pra revisitar a fonte (${err?.message ?? err}) — mantido sem alteração.\n`);
      await dormir(400);
      continue;
    }

    if (!dataEncontrada) {
      console.log(`  — Fonte não informa data de publicação em nenhum lugar reconhecido — mantido sem alteração.\n`);
      semDataEncontrada++;
      await dormir(400);
      continue;
    }

    const idadeHoras = (Date.now() - new Date(dataEncontrada).getTime()) / (60 * 60 * 1000);
    if (idadeHoras <= LIMITE_IDADE_HORAS) {
      console.log(`  ✓ Data encontrada (${dataEncontrada}) está dentro do prazo — mantido sem alteração.\n`);
      await dormir(400);
      continue;
    }

    console.log(`  ⚠ Fonte publicou em ${dataEncontrada} — ${Math.round(idadeHoras)}h atrás, acima do limite.`);

    if (noticia.status === "agendado") {
      const { error: erroUpdate } = await supabase
        .from("noticias")
        .update({ status: "rascunho", fonte_publicado_em: dataEncontrada })
        .eq("id", noticia.id);
      if (erroUpdate) {
        console.log(`  ✗ Falha ao gravar correção: ${erroUpdate.message}\n`);
        await dormir(400);
        continue;
      }
      await log("warning", "corrigirAtualidadeRetroativa", "Notícia agendada retirada da fila por estar desatualizada", {
        noticiaId: noticia.id,
        titulo: noticia.titulo,
        dataFonte: dataEncontrada,
        idadeHoras: Math.round(idadeHoras),
      });
      console.log(`  ✓ Retirada da fila (passou pra rascunho) — nunca chegou a ir ao ar.\n`);
      desatualizadasAgendadas++;
    } else {
      // Já publicada: só registra a data encontrada (rastreabilidade) e
      // levanta a bandeira pro Valter decidir — não despublica sozinho.
      await supabase.from("noticias").update({ fonte_publicado_em: dataEncontrada }).eq("id", noticia.id);
      await informar(
        "Editor-chefe",
        `Notícia já publicada pode estar desatualizada: "${noticia.titulo}" — fonte publicou em ${dataEncontrada} (${Math.round(idadeHoras)}h atrás), mas foi ao ar no Radar BV como atual.`,
        { noticiaId: noticia.id, titulo: noticia.titulo, dataFonte: dataEncontrada, idadeHoras: Math.round(idadeHoras), url: noticia.fonte_url_original },
      );
      console.log(`  ⚠ Já estava publicada — registrado alerta na Central de Transparência pra você decidir. Não tirei do ar sozinho.\n`);
      desatualizadasPublicadas++;
    }

    await dormir(400);
  }

  console.log(
    `\nConcluído: ${verificadas} verificada(s) — ${desatualizadasAgendadas} agendada(s) retirada(s) da fila, ` +
      `${desatualizadasPublicadas} publicada(s) sinalizada(s) na Central de Transparência (revisão manual), ` +
      `${semDataEncontrada} sem data encontrada na fonte.`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Erro inesperado:", err);
    process.exit(1);
  });
