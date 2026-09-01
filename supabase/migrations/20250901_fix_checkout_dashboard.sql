-- Fix 3: single RPC for checkout dashboard (merges get_tables_summary + list_table_numbers)
create or replace function public.get_checkout_dashboard(p_pin text)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_summary json;
  v_tables json;
begin
  perform public.require_valid_pin(p_pin);
  select coalesce(json_agg(row_to_json(t)), '[]'::json) into v_summary
  from (
    select o.table_number, count(*)::bigint as order_count, sum(o.total) as total, max(o.created_at) as last_order_at
    from public.orders o where o.created_at >= now() - interval '24 hours' group by o.table_number
  ) t;
  select coalesce(json_agg(table_number order by table_number), '[]'::json) into v_tables
  from public.table_tokens;
  return json_build_object('tables', v_tables, 'summary', v_summary);
end;
$$;

revoke all on function public.get_checkout_dashboard(text) from public;
grant execute on function public.get_checkout_dashboard(text) to anon, authenticated;
