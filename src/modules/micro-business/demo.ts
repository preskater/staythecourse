import type { BusinessTransfer } from "./business-transfer";
import {
  DEFAULT_DISCOUNT_TEXT,
  DEFAULT_LATE_PENALTIES,
  VAT_ZERO_MENTION,
} from "./quotes";

/**
 * A fictitious demo quote, shaped like the reference document.
 *
 * It is used only when `SEED_QUOTE_DEMO=true` (CI and a fresh local database without
 * the real, gitignored seed file). No real client, SIREN, IBAN or amount appears here:
 * the reference document itself stays outside the repository.
 */
export const DEMO_QUOTE_NUMBER = "D-2026-0001";

const BULLETS = [
  "Conception graphique",
  "Responsive design",
  "Page d'accueil",
  "Page institutionnelle",
  "Catalogue",
  "Titres professionnels",
  "Sélection du parcours",
  "Fiches détaillées",
  "Données pédagogiques",
  "Certifications",
  "Blocs de compétences",
  "Indicateurs de résultats",
  "Présentation de l'équipe",
  "Référent handicap",
  "Référent mobilité",
  "Formulaire de contact",
  "Envoi d'e-mails",
  "Partenaires",
  "Mode sombre",
  "Accessibilité web",
  "Référencement naturel",
  "Optimisation technique",
  "Intégration des données",
  "Contrôle qualité",
];

const SELLER = {
  name: "Société Démo",
  legalForm: "SAS, société par actions simplifiée",
  shareCapital: "120.00",
  siren: "000 000 000",
  vatNumber: "FR00000000000",
  email: "contact@example.test",
  phone: null,
  addressLine1: "1 rue de l'Exemple",
  addressLine2: null,
  postalCode: "75000",
  city: "Paris",
  country: "France",
  logoDataUrl: null,
  bankName: "Banque de démonstration",
  iban: "FR0000000000000000000000000",
  bic: "DEMOFR22",
};

const CLIENT_SNAPSHOT = {
  name: "Client de démonstration",
  contactName: null,
  legalId: "000000000",
  addressLine1: "9 avenue des Tests",
  addressLine2: null,
  postalCode: "75000",
  city: "Paris",
  country: "France",
  email: "client@example.test",
  vatNumber: null,
};

export function demoBusinessTransfer(): BusinessTransfer {
  return {
    version: 1,
    exportedAt: "2026-09-15T00:00:00.000Z",
    seller: {
      ...SELLER,
      defaults: {
        specialMention: VAT_ZERO_MENTION,
        latePenalties: DEFAULT_LATE_PENALTIES,
        recoveryFee: "40.00",
        discountText: DEFAULT_DISCOUNT_TEXT,
        numberPrefix: "D",
        numberPattern: "{PREFIX}-{YYYY}-{SEQ:4}",
        counter: 1,
        counterYear: 2026,
        resetYearly: true,
        defaultPaymentMethod: "BANK_TRANSFER",
        defaultPaymentAccountLabel: "Compte principal",
      },
    },
    clients: [
      {
        name: CLIENT_SNAPSHOT.name,
        contactName: null,
        email: CLIENT_SNAPSHOT.email,
        notes: null,
        legalId: CLIENT_SNAPSHOT.legalId,
        addressLine1: CLIENT_SNAPSHOT.addressLine1,
        addressLine2: null,
        postalCode: CLIENT_SNAPSHOT.postalCode,
        city: CLIENT_SNAPSHOT.city,
        country: "France",
        vatNumber: null,
      },
    ],
    paymentAccounts: [
      {
        label: "Compte principal",
        bankName: SELLER.bankName,
        iban: SELLER.iban,
        bic: SELLER.bic,
      },
    ],
    quotes: [
      {
        number: DEMO_QUOTE_NUMBER,
        issueDate: "2026-09-15",
        expiryDate: "2026-10-15",
        saleType: "SERVICE_PROVISION",
        status: "BROUILLON",
        currency: "EUR",
        sellerSnapshot: SELLER,
        clientSnapshot: CLIENT_SNAPSHOT,
        specialMention: VAT_ZERO_MENTION,
        latePenalties: DEFAULT_LATE_PENALTIES,
        recoveryFee: "40.00",
        discountText: DEFAULT_DISCOUNT_TEXT,
        paymentMethod: "BANK_TRANSFER",
        paymentAccount: {
          label: "Compte principal",
          bankName: SELLER.bankName,
          iban: SELLER.iban,
          bic: SELLER.bic,
        },
        lines: [
          {
            name: "Développement de site vitrine - Démonstration",
            description: BULLETS,
            quantity: "1",
            unit: "UNIT",
            customUnit: null,
            unitPriceHT: "1500.00",
            vatRate: "0",
            discountKind: "NONE",
            discountValue: "0.00",
          },
        ],
      },
    ],
  };
}
