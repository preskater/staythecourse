# Devis : paramètres, PDF et sauvegarde

L'onglet « Devis » de la micro-entreprise édite de vrais devis français : lignes avec
puces, quantités, unités, TVA, remises, aperçu A4 en direct et export PDF. L'interface
est en français ; cette page décrit la mise en route et les limites d'exploitation.

## Mise en route locale

```sh
npm install
npm run db:generate
npx playwright install chromium   # rendu PDF côté serveur
cp .env.example .env              # renseigner AUTH_SECRET et INTEGRATION_ENCRYPTION_KEY
docker compose up -d --wait db
npm run db:migrate
npm run db:seed
npm run dev
```

Le rendu HTML→PDF utilise Chromium par Playwright. `npm install` seul ne télécharge pas
toujours le navigateur : la commande `npx playwright install chromium` est explicite et
reproductible. Pour utiliser un Chromium système, renseigner
`PDF_CHROMIUM_EXECUTABLE_PATH` (facultatif ; voir `.env.example`).

## Configuration de l'émetteur

`/micro-business/settings` contient le bloc émetteur imprimé sur chaque devis (nom,
forme juridique, capital, SIREN, TVA, adresse, e-mail), le logo et les mentions par
défaut. Chaque devis copie ces valeurs à sa création : modifier les paramètres ne
réécrit jamais un devis déjà émis. Le logo est redimensionné par le navigateur (256 px)
et stocké comme data URL ; il n'y a ni volume de fichiers ni service de stockage. Sans
logo personnalisé, un logo neutre intégré est imprimé.

## Comptes bancaires et paiement

La même page gère plusieurs comptes bancaires (nom, banque, IBAN, BIC) : un est proposé
par défaut au nouveau devis, et chaque devis choisit son compte et son mode de paiement
(virement, carte, chèque, espèces, prélèvement, autre) dans l'onglet « Devis ». Le bloc
« Paiement » imprime le mode et l'instantané du compte choisi ; modifier ou supprimer un
compte ensuite ne change pas un devis déjà émis.

La migration `add_quote_payment_accounts` crée un premier compte « Compte principal »
depuis l'ancien bloc bancaire unique de chaque émetteur et le désigne par défaut. Les
anciens devis, qui n'ont pas d'instantané de compte, continuent d'imprimer les
coordonnées de leur instantané émetteur.

## Numérotation

Le modèle accepte les jetons `{PREFIX}`, `{YYYY}`, `{MM}` et `{SEQ:n}` ; le compteur
peut être remis à zéro chaque année. Le numéro est alloué par une seule mise à jour SQL
atomique dans la transaction de création, et l'index unique `(workspaceId, number)` est
le dernier garde-fou. Un numéro saisi à la main reste possible ; s'il dépasse le
compteur, l'éditeur propose de faire avancer celui-ci.

## Données de démonstration et confidentialité

Le devis de référence contient le SIREN et la TVA du client ainsi que l'IBAN de
l'émetteur. Il ne doit jamais entrer dans Git ni dans une image Docker :

- `reference/` est ignoré par `.gitignore` et par `.dockerignore` ;
- le seed lit `reference/devis.local.json` s'il existe, sinon il ignore les devis ;
- `SEED_QUOTE_DEMO=true` sème un devis fictif (mêmes 24 puces, 1 500 €, TVA « Aucune »)
  pour la CI ou une base jetable. Il ne remplace jamais les paramètres d'un émetteur
  déjà enregistré.

## Sauvegarde JSON

`/micro-business/settings` propose l'export et l'import d'un fichier versionné
(`version: 1`) contenant l'émetteur, les clients, les devis et leurs lignes. L'import
est additif : les clients sont rapprochés par nom, les devis par numéro, un numéro
déjà présent est ignoré, rien n'est supprimé. Les paramètres de l'émetteur sont la seule
configuration remplacée. Les deux opérations sont auditées.

## Limites connues

- Le PDF ouvre un Chromium par requête : adapté à un usage personnel, à revoir si le
  rendu devient un chemin chaud ou si un export par lot arrive.
- Chromium tourne avec `--no-sandbox` dans le conteneur non-root. La page ne contient
  que du HTML généré et des images en data URL (PNG/JPEG/WebP), sans script ni réseau.
- L'aperçu suit la frappe et reproduit le document ; pour un devis très long, la
  pagination exacte est celle du PDF (en-tête de tableau répété, lignes non coupées),
  l'aperçu pouvant afficher une feuille plus haute que le A4.
- L'enregistrement automatique suppose un seul rédacteur : deux onglets sur le même
  brouillon s'écrasent dans l'ordre des sauvegardes.

## Vérification

```sh
npm run typecheck
npm run lint
npm test
NEXT_OUTPUT=standalone npm run build
```

Puis, avec un devis créé : télécharger le PDF, vérifier deux pages A4, les totaux, la
mention de TVA, la ligne légale et `n / N` en pied de page ; créer un devis de plusieurs
pages et vérifier que l'en-tête du tableau se répète. Le contrôle d'accès est couvert
par les tests de route : session absente → 401, module désactivé → 404, rôle sans
permission d'export → 403.
