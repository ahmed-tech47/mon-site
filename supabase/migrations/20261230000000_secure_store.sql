-- AHMED STORE : catalogue public en lecture seule, écritures via store-api.
-- Migration idempotente pour Supabase / PostgreSQL.

CREATE TABLE IF NOT EXISTS public."store-data" (
  id text PRIMARY KEY,
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS public.admin_credentials (
  id text PRIMARY KEY,
  username text NOT NULL,
  password_hash text NOT NULL,
  salt text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.orders (
  id text PRIMARY KEY,
  ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  customer_name text,
  customer_phone text,
  customer_address text,
  customer_city text,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  total numeric NOT NULL CHECK (total >= 0),
  deposit numeric NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  remaining numeric NOT NULL DEFAULT 0 CHECK (remaining >= 0),
  method text,
  deposit_status text NOT NULL DEFAULT 'pending',
  remaining_status text NOT NULL DEFAULT 'pending',
  deposit_declared_at timestamptz,
  deposit_confirmed_at timestamptz,
  remaining_declared_at timestamptz,
  remaining_confirmed_at timestamptz,
  note text,
  customer_key text
);

-- Colonnes ajoutées aux versions antérieures de la table.
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS customer_key text;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS remaining_declared_at timestamptz;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS validated_at timestamptz;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS validation_source text;
CREATE UNIQUE INDEX IF NOT EXISTS orders_ref_idx ON public.orders (ref);
CREATE UNIQUE INDEX IF NOT EXISTS orders_customer_key_idx ON public.orders (customer_key) WHERE customer_key IS NOT NULL;

-- Identifiants initiaux, hachés avec PBKDF2-SHA256 (120000 iterations).
-- La valeur est celle de admin / admin1234 ; elle doit être changée dans l'espace vendeur.
INSERT INTO public.admin_credentials (id, username, password_hash, salt, updated_at)
VALUES (
  'main', 'admin',
  'pbkdf2$120000$fc27135804002ec62e2f28f21bed3394b514a8f6c8f1dee6fe91d068662b0140',
  '2479eaf2516d3c85f38a174b3253f916', now()
)
ON CONFLICT (id) DO NOTHING;

-- Migration des anciennes commandes stockées dans le JSON public, si nécessaire.
INSERT INTO public.orders (
  id, ref, created_at, customer_name, customer_phone, customer_address, customer_city,
  items, total, deposit, remaining, method, deposit_status, remaining_status
)
SELECT
  COALESCE(NULLIF(o->>'id', ''), 'legacy-' || md5(o::text)),
  'CMD-' || upper(substr(md5(o::text), 1, 6)),
  now(),
  o->>'customer_name', o->>'customer_phone', o->>'customer_address', o->>'customer_city',
  COALESCE(o->'items', '[]'::jsonb),
  COALESCE((o->>'total')::numeric, 0),
  0,
  COALESCE((o->>'total')::numeric, 0),
  COALESCE(o->>'method', 'Paiement à la livraison'),
  'pending', 'pending'
FROM public."store-data" AS s
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.data->'orders', '[]'::jsonb)) AS o
WHERE s.id = 'main'
ON CONFLICT DO NOTHING;

UPDATE public."store-data" SET data = data - 'orders'
WHERE id = 'main' AND data ? 'orders';

UPDATE public."store-data"
SET data = jsonb_set(
  data,
  '{config}',
  COALESCE(data->'config', '{}'::jsonb) - 'adminUsername' - 'adminPassword',
  true
)
WHERE id = 'main'
  AND ((data->'config' ? 'adminUsername') OR (data->'config' ? 'adminPassword'));

-- Normalisation des anciennes lignes de test avec des montants à zéro.
UPDATE public.orders
SET deposit = round(total / 2), remaining = total - round(total / 2)
WHERE (method ILIKE '%wave%' OR method ILIKE '%orange%')
  AND deposit = 0 AND remaining = 0 AND total > 0;
UPDATE public.orders SET remaining = total
WHERE deposit = 0 AND remaining = 0 AND total > 0;

-- Les anciennes commandes n'avaient pas de clé client : ce sont des historiques
-- déjà transmis au vendeur. Les nouveaux brouillons ont une clé client et restent
-- invisibles dans list-orders tant que validated_at n'est pas renseigné.
UPDATE public.orders
SET validated_at = COALESCE(validated_at, created_at),
    validation_source = COALESCE(validation_source, 'legacy')
WHERE validated_at IS NULL AND customer_key IS NULL;

CREATE INDEX IF NOT EXISTS orders_validated_idx ON public.orders (validated_at)
WHERE validated_at IS NOT NULL;

-- Mentions légales alignées sur le fonctionnement réel (acompte et serveur).
UPDATE public."store-data"
SET data = jsonb_set(data, '{config,legal,cgvText}', to_jsonb('Commandes : les articles sont réservés selon disponibilité. Wave Money et Orange Money : 50 % à la commande et 50 % à la livraison. Paiement à la livraison : total à la réception. Livraison : partout au Sénégal, délai confirmé par WhatsApp. Retours : contacter la boutique avant tout retour.'::text))
WHERE id = 'main' AND data->'config'->'legal'->>'cgvText' LIKE '%Paiement : livraison, Wave Money ou Orange Money%';
UPDATE public."store-data"
SET data = jsonb_set(data, '{config,legal,privacyText}', to_jsonb('Les coordonnées saisies dans le Compte sont enregistrées localement sur cet appareil et transmises à la boutique via la fonction sécurisée pour traiter la commande. Le récapitulatif peut aussi être envoyé par WhatsApp. Les identifiants administrateur ne sont jamais stockés dans le navigateur.'::text))
WHERE id = 'main' AND (
  data->'config'->'legal'->>'privacyText' LIKE '%uniquement dans ce navigateur%'
  OR data->'config'->'legal'->>'privacyText' LIKE '%synchronisées en ligne%'
);

ALTER TABLE public."store-data" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_credentials ENABLE ROW LEVEL SECURITY;

-- Les tables sensibles n'ont aucune politique publique : seul le service role
-- de la Edge Function les lit ou les modifie.
DO $secure$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('store-data', 'orders', 'admin_credentials')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
END
$secure$;

CREATE POLICY "Enable read access for all users"
ON public."store-data" FOR SELECT TO public USING (true);

REVOKE ALL ON public."store-data" FROM anon, authenticated;
REVOKE ALL ON public.orders, public.admin_credentials FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public."store-data" TO anon, authenticated;
GRANT ALL ON public."store-data" TO service_role;
GRANT ALL ON public.orders TO service_role;
GRANT ALL ON public.admin_credentials TO service_role;

-- Images du bucket public en lecture seule pour anon ; les uploads passent
-- par store-api avec le service role.
DROP POLICY IF EXISTS "Public upload store-images" ON storage.objects;
DROP POLICY IF EXISTS "Public update store-images" ON storage.objects;
DROP POLICY IF EXISTS "Public upload/update store-images" ON storage.objects;
DROP POLICY IF EXISTS "Public delete store-images" ON storage.objects;
DROP POLICY IF EXISTS "Public read store-images" ON storage.objects;
CREATE POLICY "Public read store-images"
ON storage.objects FOR SELECT TO public USING (bucket_id = 'store-images');
