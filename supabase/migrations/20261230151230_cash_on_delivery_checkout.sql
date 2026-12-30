-- Le parcours client proposé est désormais uniquement le paiement à la livraison.
-- Les anciennes commandes et leurs statuts sont conservés sans modification.
UPDATE public."store-data"
SET data = jsonb_set(
  data,
  '{config,legal,cgvText}',
  to_jsonb('Commandes : les articles sont réservés selon disponibilité. Paiement à la livraison : le montant total est payé à la réception. Livraison : partout au Sénégal, délai confirmé par WhatsApp. Retours : contacter la boutique avant tout retour.'::text),
  true
)
WHERE id = 'main';
