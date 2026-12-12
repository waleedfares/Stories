create table if not exists public.order_checkout_requests (
  table_number text not null,
  checkout_id uuid not null,
  order_id uuid not null unique references public.orders(id) on delete cascade,
  primary key (table_number, checkout_id)
);

alter table public.order_checkout_requests enable row level security;
revoke all on table public.order_checkout_requests from public, anon, authenticated;

create or replace function public.submit_order_with_checkout_id(
  p_token text,
  p_checkout_id uuid,
  p_customer_name text,
  p_notes text,
  p_items jsonb,
  p_local_date text,
  p_local_time text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_table text;
  v_order_id uuid;
begin
  if p_checkout_id is null then
    raise exception 'Checkout ID required';
  end if;

  select t.table_number into v_table
  from public.table_tokens t
  where t.token = p_token
  for share;

  if v_table is null then
    raise exception 'Invalid table token';
  end if;

  -- Serialize retries for this checkout until the order and its key both commit.
  perform pg_advisory_xact_lock(hashtextextended(v_table || ':' || p_checkout_id::text, 0));

  select r.order_id into v_order_id
  from public.order_checkout_requests r
  where r.table_number = v_table and r.checkout_id = p_checkout_id;

  if found then
    return v_order_id;
  end if;

  v_order_id := public.submit_order_secure(
    p_token, p_customer_name, p_notes, p_items, p_local_date, p_local_time
  );

  insert into public.order_checkout_requests (table_number, checkout_id, order_id)
  values (v_table, p_checkout_id, v_order_id);

  return v_order_id;
end;
$$;

revoke all on function public.submit_order_with_checkout_id(text, uuid, text, text, jsonb, text, text)
  from public, anon, authenticated;
grant execute on function public.submit_order_with_checkout_id(text, uuid, text, text, jsonb, text, text)
  to anon, authenticated;
