# AHMED STORE — Boutique en ligne

Boutique statique (`index.html`) avec catalogue Supabase en lecture publique, espace vendeur protégé par une Edge Function et commandes Wave / Orange Money / livraison.

## Fonctionnalités

- Catalogue, catégories, favoris, panier et fiches articles.
- Brouillon de commande local avant validation, puis référence unique et coordonnées client.
- Validation par les informations client, la déclaration de l’acompte ou la confirmation WhatsApp ; seul le brouillon validé apparaît dans l’historique client et chez le vendeur.
- **Wave Money et Orange Money : 50 % à la commande, 50 % à la livraison.**
- Paiement à la livraison : aucun acompte, le total est payé à la réception.
- Suivi des statuts : `pending`, `declared`, `confirmed`, `cancelled`.
- Espace vendeur (`index.html#admin` ou `Ctrl+Shift+A`) pour voir les commandes, confirmer les paiements et modifier le catalogue.
- Déclaration du paiement par le client et message WhatsApp prérempli vers le numéro du vendeur.

## Architecture de sécurité

Le site ne peut plus écrire directement dans Supabase avec sa clé publique :

- `public.store-data` : catalogue public, **SELECT uniquement** pour `anon`.
- `public.orders` : commandes et statuts, accessibles uniquement via la fonction serveur.
- `public.admin_credentials` : identifiants admin hachés avec **PBKDF2-SHA256**, accessibles uniquement via la fonction serveur.
- `storage.objects` : images publiques en lecture ; les imports passent par la fonction serveur authentifiée.
- `supabase/functions/store-api` : toutes les écritures sensibles et la validation des commandes.

La fonction recalcule les prix et le total à partir du catalogue serveur. Un visiteur ne peut donc pas choisir un prix ou un acompte arbitraire. Chaque nouvelle commande reçoit une clé client aléatoire nécessaire pour déclarer son paiement ; cette clé ne permet pas de confirmer un paiement à la place du vendeur.

La table `orders` distingue `validated_at` et `validation_source` (`info`, `deposit` ou `whatsapp`). `list-orders` ne retourne que les lignes avec `validated_at` renseigné. Les anciennes commandes sans clé client sont conservées comme historique `legacy` par la migration ; les nouveaux brouillons restent invisibles pour le vendeur.

### Identifiants admin

Les identifiants initiaux sont `admin` / `admin1234`. Changez-les immédiatement dans **Espace vendeur → Sécurité**.

Ils sont stockés côté serveur, pas dans `localStorage`. Après leur modification, ils sont valables sur tous les navigateurs et téléphones, et l’ancien couple ne fonctionne plus. Les sessions admin utilisent un jeton signé de 12 heures ; changer les identifiants révoque les anciens jetons.

## Commandes et WhatsApp

Le clic sur **Commander** crée seulement un brouillon dans le navigateur : aucun appel `submit-order` n’est fait et le panier est conservé. Le client doit compléter nom, téléphone, adresse et ville, puis choisir une validation :

- **Valider mes informations** transmet la commande avec la source `info` ;
- **J’ai payé l’acompte** transmet la commande avec la source `deposit` et le statut d’acompte `declared` ;
- **Ouvrir WhatsApp**, puis **J’ai envoyé le message WhatsApp**, transmet la commande avec la source `whatsapp`.

Après validation, le client voit sa référence, le total, l’acompte et le solde dans son historique. Le vendeur voit le statut et les détails dans **Commandes**, puis vérifie le reçu avant de confirmer.

Le bouton WhatsApp ouvre `wa.me` avec un message prérempli vers le numéro du vendeur. **L’utilisateur doit cliquer puis envoyer dans WhatsApp** : aucun envoi automatique n’est prétendu, et la case « J’ai envoyé » est une confirmation déclarée par le client. Un envoi automatique vérifiable nécessiterait la configuration d’un fournisseur WhatsApp Business API avec ses identifiants ; ce fournisseur n’est pas configuré dans cette version.

Une déclaration de paiement est une information déclarée par le client, pas une preuve bancaire. Le vendeur reste responsable de la vérification du paiement.

## Déploiement Supabase

1. Appliquer les migrations SQL du projet Supabase.
2. Déployer `supabase/functions/store-api/index.ts` sous le slug `store-api` avec `verify_jwt = false` (l’authentification admin est faite par le jeton de la fonction).
3. Créer le secret serveur `ADMIN_SESSION_SECRET` avec une valeur aléatoire longue. Ne jamais le mettre dans `index.html`.
4. Déployer `index.html` sur l’hébergeur statique et vérifier que la fonction répond aux requêtes `POST`.

Le projet utilise l’URL Supabase et la clé publishable publiques dans `index.html`. La clé service role et le secret de session restent uniquement sur Supabase.

## Vérifications

- Syntaxe JavaScript du fichier `index.html`.
- Tests de la fonction avec un catalogue et une base simulés : login, autorisation, validation des prix, acompte 50/50, déclarations, changement d’identifiants et upload d’image.
- Test DOM du parcours panier → brouillon → validation info/acompte/WhatsApp → espace vendeur, avec absence d’appel serveur avant validation.
- Vérifier les politiques RLS après chaque migration et tester la fonction déployée avant la mise en ligne.

Pour éviter les anciennes versions en cache, configurez `Cache-Control: no-cache, must-revalidate` sur `index.html`.
