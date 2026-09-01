-- Down-migration for Fix 2: revert update_menu_item_secure to direct assignment (wipes NULL).
-- Run if new behavior causes issue (e.g. staff reports "can't clear image" or image persists when should be cleared).
-- This reverts to pre-Fix2 semantics where every save must send full image_base64 or it is wiped.
-- Rollback speed: <30s via Supabase SQL editor.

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

-- After down, client must re-add fetchMenuItemImageBase64 calls to preserve images (see git history).
