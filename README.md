[Uploading README.md…]()
# AHMED STORE — Boutique en ligne

Boutique statique monolithique (`index.html`) avec synchronisation cloud via **Supabase** et commandes via WhatsApp / Wave / Orange Money.

## Ce qui est inclus

- Catalogue produits avec catégories, favoris, panier et fiche article
- Espace vendeur discret (`index.html#admin` ou `Ctrl+Shift+A`)
- Synchronisation Supabase avec indicateur visuel, timeout (`8 s`), bouton **Réessayer** et détection de mise à jour (`version` / `updatedAt`)
- Identifiants administrateur conservés **uniquement en local** (`localStorage`), exclus du payload Supabase et de l'export JSON
- Commandes incluses dans la synchronisation Supabase et préservées lors des rechargements
- Balises SEO / Open Graph / Twitter, favicon inline, `preconnect` et `Content-Security-Policy`
- Accessibilité des fenêtres modales (`role="dialog"`, `aria-modal`, piège de focus, restauration du focus)

## Configuration Supabase

Table attendue : `store-data`

| Colonne | Type | Description |
| :--- | :--- | :--- |
| `id` | `text` (PK) | Identifiant de la ligne (`main`) |
| `data` | `jsonb` | État public de la boutique (`version`, `updatedAt`, `config`, `categories`, `products`, `orders`) |

### Sécurité recommandée (RLS)

L'espace vendeur repose sur une vérification locale côté client. Pour une vraie protection en production :

1. Activez **Row Level Security (RLS)** sur `store-data`.
2. Autorisez `SELECT` pour `anon` (lecture du catalogue).
3. Restreignez `INSERT` / `UPDATE` / `DELETE` aux utilisateurs authentifiés (Supabase Auth) ou à une Edge Function.
4. Changez immédiatement les identifiants par défaut (`admin` / `admin1234`) dans l'onglet **Sécurité** de l'espace vendeur.

## Déploiement

Le site est 100 % statique : déployez `index.html` sur Netlify, Vercel, Cloudflare Pages ou GitHub Pages.

Pour éviter que les navigateurs affichent une ancienne version après une mise à jour, configurez l'en-tête HTTP suivant sur `index.html` :

```
Cache-Control: no-cache, must-revalidate
```

## Développement & vérifications

```bash
npm install
npm test
```

Le script `test/smoke.js` vérifie :
- la validité syntaxique du JavaScript inline (`acorn`)
- l'absence de fuite d'identifiants admin dans `buildCloudPayload` et `exportJSON`
- la présence du timeout/retry Supabase, de la barre de synchro, de la détection de version, de la CSP, des attributs ARIA et du piège de focus.
