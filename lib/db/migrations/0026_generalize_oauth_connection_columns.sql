-- 0026_generalize_oauth_connection_columns — the connection store is now
-- provider-agnostic. The columns still hold exactly the same data, but their
-- names describe the role instead of Etsy's vocabulary:
--
--   keystring_encrypted -> app_key_encrypted (the BYO app's public half)
--   shop_id             -> account_id        (the connected account id)
--   shop_name           -> account_name      (its display name)
--
-- Provider-specific naming lives in lib/integrations/providers/<provider>.ts;
-- routes, the token broker, and the UI never branch on a provider slug.
ALTER TABLE oauth_connections
  RENAME COLUMN keystring_encrypted TO app_key_encrypted;

ALTER TABLE oauth_connections
  RENAME COLUMN shop_id TO account_id;

ALTER TABLE oauth_connections
  RENAME COLUMN shop_name TO account_name;
