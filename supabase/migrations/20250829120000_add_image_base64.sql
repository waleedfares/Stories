-- Upload-time base64 (Option A v2): store data:image/webp;base64,... once at upload.
-- Run this in Supabase SQL editor (idempotent).
alter table public.menu add column if not exists image_base64 text;

-- Extend RPCs to accept p_image_base64 (default null keeps backward compat)
create or replace function insert_menu_item_secure(
  p_pin text,
  p_id text,
  p_category text,
  p_title_en text,
  p_title_ar text,
  p_description_en text,
  p_description_ar text,
  p_price numeric,
  p_image text,
  p_image_base64 text default null,
  p_not_served_windows jsonb default '[]'::jsonb,
  p_is_available boolean default true,
  p_modifiers jsonb default '[]'::jsonb
) returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_valid_pin(p_pin);
  if exists (select 1 from public.menu where id = p_id) then
    raise exception 'An item with this id already exists';
  end if;
  insert into public.menu (
    id, category, title_en, title_ar, description_en, description_ar,
    price, image, image_base64, not_served_windows, is_available, modifiers
  ) values (
    p_id, p_category, p_title_en, p_title_ar, p_description_en, p_description_ar,
    p_price, p_image, p_image_base64, p_not_served_windows, p_is_available, p_modifiers
  );
end;
$$;

create or replace function update_menu_item_secure(
  p_pin text,
  p_id text,
  p_title_en text,
  p_title_ar text,
  p_description_en text,
  p_description_ar text,
  p_price numeric,
  p_image text,
  p_image_base64 text default null,
  p_not_served_windows jsonb default '[]'::jsonb,
  p_is_available boolean default true,
  p_modifiers jsonb default '[]'::jsonb
) returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_valid_pin(p_pin);
  update public.menu set
    title_en = p_title_en,
    title_ar = p_title_ar,
    description_en = p_description_en,
    description_ar = p_description_ar,
    price = p_price,
    image = p_image,
    image_base64 = p_image_base64,
    not_served_windows = p_not_served_windows,
    is_available = p_is_available,
    modifiers = p_modifiers
  where id = p_id;
end;
$$;
