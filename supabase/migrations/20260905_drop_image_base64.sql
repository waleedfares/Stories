-- ============================================================================
-- Migration: Drop image_base64 column and update RPCs
-- Date: 2026-09-05
-- Purpose: Eliminate the heavy image_base64 column to save database disk space
--          and prevent potential transit egress. Cloudflare R2 is now the
--          canonical storage for all dish images.
-- ============================================================================

-- 1. Drop the image_base64 column from public.menu
alter table public.menu drop column if exists image_base64;

-- 2. Update insert_menu_item_secure:
--    Keep p_image_base64 in signature with default null for backward compatibility,
--    but omit it from the INSERT statement.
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
    price, image, not_served_windows, is_available, modifiers
  ) values (
    p_id, p_category, p_title_en, p_title_ar, p_description_en, p_description_ar,
    p_price, p_image, p_not_served_windows, p_is_available, p_modifiers
  );
end;
$$;

-- 3. Update update_menu_item_secure:
--    Keep p_image_base64 with default null for signature compatibility,
--    but omit image_base64 from the UPDATE statement.
create or replace function update_menu_item_secure(
  p_pin text,
  p_id text,
  p_title_en text,
  p_title_ar text,
  p_description_en text,
  p_description_ar text,
  p_price numeric,
  p_image text default null,
  p_image_base64 text default null,
  p_not_served_windows jsonb default '[]'::jsonb,
  p_is_available boolean default true,
  p_modifiers jsonb default '[]'::jsonb,
  p_clear_image boolean default false
) returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.require_valid_pin(p_pin);

  update public.menu set
    title_en = p_title_en,
    title_ar = p_title_ar,
    description_en = p_description_en,
    description_ar = p_description_ar,
    price = p_price,
    image = CASE WHEN p_clear_image THEN NULL ELSE COALESCE(p_image, image) END,
    not_served_windows = p_not_served_windows,
    is_available = p_is_available,
    modifiers = p_modifiers
  where id = p_id;
end;
$$;
