import type { ReactNode } from "react";
import { DEFAULT_LOGO_DATA_URL, type QuoteDocumentData } from "./quotes";
import { QUOTE_DOCUMENT_CSS } from "./quote-document-css";

/**
 * The A4 quote document: the same component feeds the live preview and the PDF.
 *
 * It is a pure function of a plain view model (strings only, no `Decimal`, no `Date`),
 * contains no hooks and imports nothing server-side. The CSS travels inside the
 * component so a detached `page.setContent` document looks exactly like the preview.
 *
 * The two sheets are explicit. The first holds the identity, the lines, the totals and
 * the payment block; the second the legal texts and the signature. In print the second
 * sheet starts on a new page (`break-before: page`) and the screen footers give way to
 * Chromium's footer template, which numbers every printed page.
 */

function addressLines(party: {
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;
}): string[] {
  const cityLine = [party.postalCode, party.city].filter(Boolean).join(" ");
  const lastLine = [cityLine, party.country].filter(Boolean).join(" - ");

  return [party.addressLine1, party.addressLine2, lastLine].filter(
    (line): line is string => typeof line === "string" && line.trim() !== "",
  );
}

function partyLines(lines: string[]): ReactNode {
  return lines.map((line, index) => <p key={`${index}-${line}`}>{line}</p>);
}

export function QuoteDocument({ data }: { data: QuoteDocumentData }) {
  const sellerAddress = addressLines(data.seller);
  const clientAddress = addressLines(data.client);

  return (
    <div className="qd-root">
      <style>{QUOTE_DOCUMENT_CSS}</style>

      <section className="qd-page" aria-label="Devis, page 1">
        <div className="qd-top">
          <div className="qd-left">
            <div className="qd-logo">
              {/* eslint-disable-next-line @next/next/no-img-element -- the detached PDF HTML has no Next image runtime */}
              <img
                src={data.seller.logoDataUrl ?? DEFAULT_LOGO_DATA_URL}
                alt={data.seller.logoDataUrl ? `Logo ${data.seller.name}` : "Logo par défaut"}
              />
            </div>

            <h1 className="qd-title">Devis</h1>
            <dl className="qd-meta">
              <div>
                <dt>Numéro</dt>
                <dd>{data.number}</dd>
              </div>
              <div>
                <dt>Date d&apos;émission</dt>
                <dd>{data.issueDateLabel}</dd>
              </div>
              <div>
                <dt>Date d&apos;expiration</dt>
                <dd>{data.expiryDateLabel}</dd>
              </div>
              <div>
                <dt>Type de vente</dt>
                <dd>{data.saleTypeLabel}</dd>
              </div>
            </dl>
          </div>

          <div className="qd-parties">
            <div className="qd-party">
              <p className="qd-label">Émetteur ou Émettrice</p>
              <p className="qd-name">{data.seller.name}</p>
              {partyLines(sellerAddress)}
              {data.seller.email ? <p>{data.seller.email}</p> : null}
            </div>

            <div className="qd-party">
              <p className="qd-label">Client ou Cliente</p>
              <p className="qd-name">{data.client.name}</p>
              {data.client.legalId ? <p>{data.client.legalId}</p> : null}
              {partyLines(clientAddress)}
              {data.client.email ? <p>{data.client.email}</p> : null}
              {data.client.vatNumber ? (
                <p className="qd-vat">N° de TVA {data.client.vatNumber}</p>
              ) : null}
            </div>
          </div>
        </div>

        <table className="qd-products">
          <thead>
            <tr>
              <th scope="col">Produits</th>
              <th scope="col">Qté</th>
              <th scope="col" className="qd-num">
                Prix u. HT
              </th>
              <th scope="col">TVA (%)</th>
              <th scope="col" className="qd-num">
                Total HT
              </th>
              <th scope="col" className="qd-num">
                Total TTC
              </th>
            </tr>
          </thead>
          <tbody>
            {data.lines.map((line, index) => (
              <tr key={`${index}-${line.name}`}>
                <td>
                  {line.name}
                  {line.bullets.length > 0 ? (
                    <ul className="qd-bullets">
                      {line.bullets.map((bullet, bulletIndex) => (
                        <li key={`${bulletIndex}-${bullet}`}>{bullet}</li>
                      ))}
                    </ul>
                  ) : null}
                </td>
                <td>
                  {line.quantityLabel} {line.unitLabel}
                </td>
                <td className="qd-num">{line.unitPriceHTLabel}</td>
                <td>{line.vatRateLabel}</td>
                <td className="qd-num">{line.totalHTLabel}</td>
                <td className="qd-num">{line.totalTTCLabel}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="qd-bottom">
          <div className="qd-vat">
            <h3 className="qd-section-title">Détails TVA</h3>
            <table>
              <thead>
                <tr>
                  <th scope="col">Taux</th>
                  <th scope="col" className="qd-num">
                    Montant TVA
                  </th>
                  <th scope="col" className="qd-num">
                    Base HT
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.vatGroups.map((group) => (
                  <tr key={group.rateLabel}>
                    <td>{group.rateLabel}</td>
                    <td className="qd-num">{group.vatLabel}</td>
                    <td className="qd-num">{group.baseHTLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="qd-recap">
            <h3 className="qd-section-title">Récapitulatif</h3>
            <div className="qd-recap-row">
              <span>Total HT</span>
              <span>{data.totals.totalHTLabel}</span>
            </div>
            <div className="qd-recap-row">
              <span>Total TVA</span>
              <span>{data.totals.totalVATLabel}</span>
            </div>
            <div className="qd-recap-total">
              <span>Total TTC</span>
              <span>{data.totals.totalTTCLabel}</span>
            </div>
          </div>
        </div>

        <div className="qd-payment-row">
          <div className="qd-payment">
            <h3>Paiement</h3>
            <dl>
              <div>
                <dt>Mode de paiement</dt>
                <dd>{data.paymentMethodLabel}</dd>
              </div>
              <div>
                <dt>Établissement</dt>
                <dd>{data.paymentAccount?.bankName ?? data.paymentAccount?.label ?? "—"}</dd>
              </div>
              <div>
                <dt>IBAN</dt>
                <dd>{data.paymentAccount?.iban ?? "—"}</dd>
              </div>
              <div>
                <dt>BIC</dt>
                <dd>{data.paymentAccount?.bic ?? "—"}</dd>
              </div>
            </dl>
          </div>

          {data.specialMention ? (
            <div className="qd-mention">
              <p className="qd-label">Mention spéciale</p>
              <p>{data.specialMention}</p>
            </div>
          ) : null}
        </div>

        <footer className="qd-footer">
          <span>{data.legalLine}</span>
          <span>1 / 2</span>
        </footer>
      </section>

      <section className="qd-page qd-page--legal" aria-label="Devis, page 2">
        <div className="qd-legal">
          {data.latePenalties ? (
            <p>
              <strong>Pénalités de retard :</strong> {data.latePenalties}
            </p>
          ) : null}
          <p>
            <strong>
              Indemnité forfaitaire pour frais de recouvrement en cas de retard de
              paiement :
            </strong>{" "}
            {data.recoveryFeeLabel}
          </p>
          {data.discountText ? (
            <p>
              <strong>Escompte :</strong> {data.discountText}
            </p>
          ) : null}
        </div>

        <div className="qd-signature">
          <p className="qd-signature-title">
            Date et signature précédées de la mention « Bon pour accord »
          </p>
          <div className="qd-sign-box" />
          <p className="qd-sign-line">
            Bon pour accord le <span className="qd-blank" />
          </p>
        </div>

        <footer className="qd-footer">
          <span>{data.legalLine}</span>
          <span>2 / 2</span>
        </footer>
      </section>
    </div>
  );
}
