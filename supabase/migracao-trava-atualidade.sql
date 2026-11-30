-- Migração: Trava de Atualidade (30/11/2026) — flagrado por Valter: "ela
-- pega a notícia de 2, 3 dias atrás e bota como foi de hoje".
--
-- Adiciona `fonte_publicado_em`: a data que a FONTE original informou (ex:
-- <pubDate> de um feed RSS), diferente de `criado_em` (quando o Radar BV
-- processou) e de `data_publicacao` (quando o Radar BV exibiu no site). A
-- partir desta migração + do deploy do worker, toda notícia nova passa a
-- guardar essa data (quando a fonte informa — nem toda fonte HTML tem essa
-- informação, e nesse caso fica null, sem problema).
--
-- O worker agora também DESCARTA automaticamente, antes de gastar qualquer
-- IA, qualquer item cuja fonte informe uma data publicada há mais de 60h
-- (2,5 dias) — ver `estaDesatualizado` em worker/src/collector.ts.
--
-- Rode direto no SQL Editor do Supabase, numa única execução.

alter table noticias add column if not exists fonte_publicado_em timestamptz;

comment on column noticias.fonte_publicado_em is
  'Data que a fonte original publicou o conteúdo (ex: pubDate do RSS). Null quando a fonte não informa. Distinto de criado_em (quando o Radar BV processou) e data_publicacao (quando exibiu no site).';
