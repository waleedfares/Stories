create or replace function public.get_kitchen_queue_version(p_pin text, p_limit int default 30)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_version text;
begin
  if nullif(btrim(p_pin), '') is null or public.verify_kitchen_pin(p_pin) is not true then
    return null;
  end if;

  -- Match fetch_kitchen_orders. xmin changes whenever an order row changes.
  select md5(coalesce(string_agg(q.row_version, ',' order by q.created_at desc, q.id desc), ''))
  into v_version
  from (
    select o.id, o.created_at, o.id::text || ':' || o.xmin::text as row_version
    from public.orders o
    where o.paid = false and o.created_at > now() - interval '14 days'
    order by o.created_at desc, o.id desc
    limit least(greatest(p_limit, 1), 100)
  ) q;

  return v_version;
end;
$$;

revoke all on function public.get_kitchen_queue_version(text, int) from public, anon, authenticated;
grant execute on function public.get_kitchen_queue_version(text, int) to anon, authenticated;
