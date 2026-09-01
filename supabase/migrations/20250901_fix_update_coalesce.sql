-- Fix 2: preserve image when caller omits it; explicit clear via p_clear_image
-- Deploy order: this SQL must be live BEFORE new client ships (new client omits image on toggles/text edits).
-- Verify live: select pg_get_functiondef('public.update_menu_item_secure(text,text,text,text,text,text,numeric,text,text,jsonb,boolean,jsonb,boolean)'::regprocedure);
-- Must contain COALESCE and p_clear_image.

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
    image_base64 = CASE WHEN p_clear_image THEN NULL ELSE COALESCE(p_image_base64, image_base64) END,
    not_served_windows = p_not_served_windows,
    is_available = p_is_available,
    modifiers = p_modifiers
  where id = p_id;
end;
$$;

-- Keep old signature callable (p_clear_image default false ensures backward compat with old clients sending explicit image)
-- No need to drop old variant; default param makes it compatible.
