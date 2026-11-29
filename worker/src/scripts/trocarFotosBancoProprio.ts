/**
 * Troca retroativa das fotos do Banco de Imagens Próprias já usadas em
 * notícias (29/11/2026, pedido direto de Valter: depois de desativar o uso
 * dessas fotos nas notícias novas — ver images.ts, obterImagemParaMateria —
 * ele pediu pra corrigir também o que já saiu publicado/agendado usando
 * essas fotos).
 *
 * Como identificar quais notícias usaram o Banco de Imagens Próprias: toda
 * foto vinda de lá grava o crédito fixo "Foto: Radar BV" (ver
 * buscarImagemBancoProprio em images.ts) — nenhuma outra fonte de imagem usa
 * esse texto exato (banco livre grava o crédito do banco de origem, e o
 * fallback institucional tem o próprio crédito cadastrado). Então basta
 * procurar por esse crédito específico.
 *
 * Pra cada notícia encontrada, pede uma foto nova com obterImagemParaMateria
 * — como o banco próprio já está desativado nessa função, ela vai direto pro
 * banco de imagens livre ou pro fallback institucional, nunca mais cai de
 * volta numa foto própria.
 *
 * Rodar manualmente (uma vez agora):
 *
 *   npm run trocar-fotos-proprias
 *
 * Nota sobre o .env: igual ao corrigirGeografiaRetroativa.ts — o .env de
 * verdade fica na raiz do projeto, um nível acima da pasta worker/, por isso
 * o carregamento explícito abaixo e os imports dinâmicos mais adiante.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import type { Editoria } from "../types.js";

// __dirname (não import.meta.url) porque o projeto compila pra CommonJS.
const diretorioDoScript = __dirname;
const candidatosEnv = [
  path.resolve(diretorioDoScript, "../../.env"), // worker/.env
  path.resolve(diretorioDoScript, "../../../.env"), // raiz do projeto (ao lado da pasta worker) — onde o Valter guarda o .env de verdade
  path.resolve(process.cwd(), ".env"), // fallback: pasta de onde o comando foi rodado
];
for (const candidato of candidatosEnv) {
  if (existsSync(candidato)) {
    dotenv.config({ path: candidato });
  }
}

function dormir(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface NoticiaComFotoPropria {
  id: string;
  titulo: string;
  subtitulo: string | null;
  tags: string[] | null;
  editoria: Editoria;
  status: string;
  imagem_credito: string | null;
}

const CREDITO_BANCO_PROPRIO = "Foto: Radar BV";

async function main(): Promise<void> {
  // Imports dinâmicos de propósito — ver nota sobre o .env acima: esses
  // módulos leem a configuração (Supabase etc.) assim que são carregados,
  // então só podem ser importados DEPOIS do dotenv.config() já ter rodado.
  const { supabase } = await import("../db.js");
  const { log } = await import("../logger.js");
  const { obterImagemParaMateria } = await import("../images.js");

  console.log('Troca de fotos do Banco de Imagens Próprias — buscando notícias com crédito "Foto: Radar BV"...\n');

  const { data: noticias, error } = await supabase
    .from("noticias")
    .select("id, titulo, subtitulo, tags, editoria, status, imagem_credito")
    .in("status", ["agendado", "publicado"])
    .eq("imagem_credito", CREDITO_BANCO_PROPRIO)
    .returns<NoticiaComFotoPropria[]>();

  if (error) {
    console.error("Erro ao buscar notícias:", error.message);
    process.exitCode = 1;
    return;
  }

  if (!noticias || noticias.length === 0) {
    console.log("Nenhuma notícia encontrada usando foto do Banco de Imagens Próprias.");
    return;
  }

  console.log(`${noticias.length} notícia(s) encontrada(s) usando foto própria. Trocando cada uma...\n`);

  let trocadas = 0;

  for (const noticia of noticias) {
    console.log(`→ [${noticia.status}] "${noticia.titulo}" (editoria: ${noticia.editoria})`);

    const palavraChave = noticia.tags?.[0] || noticia.editoria;
    let imagem;
    try {
      imagem = await obterImagemParaMateria(palavraChave, noticia.editoria, {
        titulo: noticia.titulo,
        subtitulo: noticia.subtitulo ?? "",
        tags: noticia.tags ?? [],
      });
    } catch (err: any) {
      console.error(`  ✗ Falha ao buscar foto nova, pulando essa notícia: ${err?.message ?? err}`);
      continue;
    }

    const { error: erroUpdate } = await supabase
      .from("noticias")
      .update({
        imagem_url: imagem.url,
        imagem_credito: imagem.credito,
        imagem_e_fallback: imagem.eFallback,
      })
      .eq("id", noticia.id);

    if (erroUpdate) {
      console.error(`  ✗ Falha ao gravar a troca: ${erroUpdate.message}`);
      continue;
    }

    await log("warning", "trocarFotosBancoProprio", "Foto do Banco de Imagens Próprias trocada a pedido do Valter", {
      noticiaId: noticia.id,
      titulo: noticia.titulo,
      editoria: noticia.editoria,
    });

    console.log(`  ✓ Trocada. Nova foto: ${imagem.eFallback ? "institucional genérica (nenhuma foto livre combinou)" : imagem.credito}\n`);
    trocadas++;

    // Pausa curta entre cada troca pra não estourar o limite de taxa dos
    // bancos de imagem gratuitos (Unsplash/Pixabay/Pexels) nem da IA.
    await dormir(500);
  }

  console.log(`\nConcluído: ${noticias.length} notícia(s) com foto própria encontrada(s), ${trocadas} trocada(s) com sucesso.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Erro inesperado:", err);
    process.exit(1);
  });
