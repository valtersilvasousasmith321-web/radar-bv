-- Diagnóstico rápido de saúde do worker (rodar agora na Supabase SQL Editor,
-- enquanto o Painel do Administrador novo ainda não foi implantado).
--
-- Como ler o resultado:
--  1) "ultimos_logs": se a coluna criado_em do log mais recente já tiver
--     mais de ~30-40 minutos de atraso em relação ao horário atual, o
--     worker (processo no notebook) provavelmente parou ou travou.
--  2) "noticias_por_dia": mostra quantas notícias foram criadas por dia nos
--     últimos 7 dias. Se os últimos 1-2 dias aparecerem com 0 (ou nem
--     aparecerem), confirma que parou de sair matéria.
--  3) "erros_recentes": lista os erros/críticos mais recentes — geralmente
--     aponta a causa raiz (ex: API de IA sem cota, fonte derrubada).

-- 1) Últimos 20 logs do sistema (geral)
select criado_em, nivel, origem, mensagem
from logs_sistema
order by criado_em desc
limit 20;

-- 2) Notícias criadas por dia, últimos 7 dias
select
  date_trunc('day', criado_em) as dia,
  count(*) as total_noticias,
  count(*) filter (where status = 'publicado') as publicadas,
  count(*) filter (where status = 'agendado') as agendadas,
  count(*) filter (where status = 'rascunho') as rascunhos
from noticias
where criado_em >= now() - interval '7 days'
group by 1
order by 1 desc;

-- 3) Erros/críticos das últimas 48h (causa raiz mais provável)
select criado_em, nivel, origem, mensagem, detalhes
from logs_sistema
where nivel in ('error', 'critico')
  and criado_em >= now() - interval '48 hours'
order by criado_em desc
limit 30;
