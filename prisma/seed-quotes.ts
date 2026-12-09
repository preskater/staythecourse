import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  parseBusinessTransfer,
  type BusinessTransfer,
} from "../src/modules/micro-business/business-transfer";
import { demoBusinessTransfer } from "../src/modules/micro-business/demo";
import { ensureQuoteSeed } from "../src/modules/micro-business/repository";

/**
 * Seeds the quote section, from the real (gitignored) file or the fictitious demo.
 *
 * The real reference quote contains a client's SIREN, VAT number and the seller's IBAN.
 * It must stay in `reference/` — gitignored and excluded from the Docker build — and is
 * only ever read from this local path or `SEED_REFERENCE_QUOTE_FILE`. The image and CI
 * never see it; the fictitious demo is seeded instead when `SEED_QUOTE_DEMO=true`.
 *
 * Output is counts only: a quote number, a client name or an amount never reaches the
 * container logs.
 */
export async function seedQuotes(workspaceId: string): Promise<void> {
  const file =
    process.env.SEED_REFERENCE_QUOTE_FILE ?? "reference/devis.local.json";

  let payload: BusinessTransfer | null = null;

  try {
    const text = await readFile(resolve(file), "utf8");
    const parsed = parseBusinessTransfer(JSON.parse(text));
    if (!parsed.ok) {
      throw new Error(
        `SEED_REFERENCE_QUOTE_FILE (${file}) is not a valid quote export: ${parsed.message}`,
      );
    }
    payload = parsed.data;
    console.log("Quote seed: using the local reference file.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    if (process.env.SEED_QUOTE_DEMO === "true") {
      payload = demoBusinessTransfer();
      console.log("Quote seed: using the fictitious demo quote.");
    }
  }

  if (!payload) {
    console.log(
      "Quote seed: no local reference file and SEED_QUOTE_DEMO is not set; skipped.",
    );
    return;
  }

  const outcome = await ensureQuoteSeed(workspaceId, payload);
  console.log(
    `Quote seed ready: ${outcome.quotesCreated} quote(s) created, ${outcome.clientsCreated} client(s) created, seller ${outcome.sellerCreated ? "created" : "kept"}.`,
  );
}
