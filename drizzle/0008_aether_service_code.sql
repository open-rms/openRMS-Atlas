-- Aether HF gateways list under AETHER on Winlink (dialed as VARA), like MERCURY, XARA and DATA2G.
INSERT INTO "service_code" ("code", "visibility", "description") VALUES
  ('AETHER', 'public', 'Aether HF gateways (dialed as VARA)')
ON CONFLICT ("code") DO UPDATE SET "visibility" = 'public', "description" = EXCLUDED."description";
