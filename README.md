# AHMED STORE — Boutique en ligne

Boutique statique (`index.html`) avec catalogue Supabase en lecture publique, espace vendeur protégé par une Edge Function et commandes en paiement à la livraison ou par Wave selon le réglage de chaque article.

## Parcours client

- Catalogue, catégories, favoris, panier et fiches articles.
- **Paiement à la livraison ou Wave selon le réglage administrateur de chaque article.** Pour la livraison, le montant total est payé à la réception. Pour Wave, le numéro, le lien et le message de paiement sont configurables dans l’espace admin.
- Orange Money n’est pas proposé. Les anciennes commandes mobile money restent conservées pour l’historique et la gestion vendeur.
- Le bouton **COMMANDER** ouvre directement WhatsApp vers le numéro du vendeur, avec un message prérempli : nom et prénom, téléphone, quartier/adresse, ville, articles avec leurs liens, total et instructions du mode de paiement choisi. Il n'y a plus d'écran « Confirmer votre commande ».
- Si un panier contient des articles avec des modes de paiement différents, il faut les commander séparément ; le bouton est désactivé pour éviter un message ou une commande ambiguë.
- Si les coordonnées sont incomplètes, le client est redirigé vers **Mon compte** avant l'ouverture de WhatsApp.
- La commande est également enregistrée via `submit-order` en arrière-plan. Après un enregistrement du panier réussi, le panier est vidé ; une commande directe ne modifie pas le panier. Si l'enregistrement échoue, WhatsApp reste ouvert et le panier est conservé.
- Le client doit envoyer manuellement le message dans WhatsApp. L'historique **Mes commandes** contient les commandes enregistrées sur l'appareil.

Il n'y a plus de bouton « J'ai payé l'acompte », de déclaration de solde ou de confirmation d'envoi WhatsApp par le client. Le vendeur vérifie lui-même tout paiement avant de le confirmer.

## Espace vendeur

L'espace vendeur (`index.html#admin` ou `Ctrl+Shift+A`) permet de :

- voir les commandes confirmées et leurs coordonnées ;
- suivre le paiement à la livraison ou Wave et confirmer sa réception après vérification ;
- gérer les anciennes commandes mobile money sans aucune déclaration client ;
- choisir **Paiement à la livraison** ou **Paiement par Wave** dans la fiche de chaque article ;
- modifier le numéro, le lien, le message et le visuel Wave ;
- modifier les liens Facebook, Instagram, Snapchat et WhatsApp de la barre du haut ;
- modifier le catalogue et la configuration de la boutique.

Le bouton WhatsApp du vendeur ouvre un récapitulatif prérempli. L'envoi reste manuel.

## Architecture de sécurité

Le site ne peut pas écrire directement dans Supabase avec sa clé publique :

- `public.store-data` : catalogue public, **SELECT uniquement** pour `anon`.
- `public.orders` : commandes et statuts, accessibles uniquement via la fonction serveur.
- `public.admin_credentials` : identifiants admin hachés avec **PBKDF2-SHA256**, accessibles uniquement via la fonction serveur.
- `storage.objects` : images publiques en lecture ; les imports passent par la fonction serveur authentifiée.
- `supabase/functions/store-api` : toutes les écritures sensibles et la validation des commandes.

La fonction recalcule les prix, les noms, les quantités et le mode de paiement à partir du catalogue serveur. Le client ne peut pas choisir un mode non autorisé par l’admin. Les commandes mixtes livraison/Wave sont refusées et doivent être passées séparément. Les nouvelles commandes sont enregistrées avec `method = "Paiement à la livraison"` ou `"Paiement par Wave"`, `deposit = 0`, `remaining = total` et `validated_at` renseigné. `list-orders` ne retourne que les lignes avec `validated_at` renseigné. Les anciennes lignes `legacy` sont conservées.

L'ancien endpoint public `declare-payment` est retiré. Les statuts de paiement sont modifiés uniquement par un jeton vendeur via `update-order`.

### Identifiants admin

Les identifiants initiaux sont `admin` / `admin1234`. Changez-les immédiatement dans **Espace vendeur → Sécurité**.

Ils sont stockés côté serveur, pas dans `localStorage`. Après leur modification, ils sont valables sur tous les navigateurs et téléphones, et l'ancien couple ne fonctionne plus. Les sessions admin utilisent un jeton signé de 12 heures ; changer les identifiants révoque les anciens jetons.

## Déploiement Supabase

1. Appliquer les migrations SQL du projet Supabase, notamment `20261230151230_cash_on_delivery_checkout`.
2. Déployer `supabase/functions/store-api/index.ts` sous le slug `store-api` avec `verify_jwt = false` (l'authentification admin est faite par le jeton de la fonction).
3. Créer le secret serveur `ADMIN_SESSION_SECRET` avec une valeur aléatoire longue. Ne jamais le mettre dans `index.html`.
4. Déployer `index.html` sur l’hébergeur statique et vérifier le parcours de commande ainsi que la réponse de la fonction.

Le projet utilise l'URL Supabase et la clé publishable publiques dans `index.html`. La clé service role et le secret de session restent uniquement sur Supabase.

## Vérifications

- Syntaxe JavaScript du fichier `index.html` et typage de la fonction.
- Tests de la fonction avec catalogue et base simulés : autorisation, prix serveur, commande à la livraison, commande Wave autorisée par le catalogue, refus d’un mode non autorisé ou d’Orange Money, refus des commandes mixtes, absence de déclaration client et changement d'identifiants.
- Test DOM du parcours panier/direct → WhatsApp prérempli avec livraison ou Wave → historique client → espace vendeur, sans confirmation intermédiaire, et vérification des quatre liens sociaux.
- Vérifier les politiques RLS après chaque migration et tester la fonction déployée avant la mise en ligne.

Pour éviter les anciennes versions en cache, configurez `Cache-Control: no-cache, must-revalidate` sur `index.html`.
