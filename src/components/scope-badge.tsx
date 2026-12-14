import { Badge } from "@/components/ui";
import { RECORD_SCOPE_LABELS, type RecordScope } from "@/modules/identity/scope";

/**
 * The scope of one record, as a badge (M8-02).
 *
 * Pure and server-renderable: the tables and the forms import it without touching the
 * session or the database.
 */
const TONES: Record<RecordScope, "neutral" | "positive" | "warning"> = {
  PRIVATE: "neutral",
  SHARED: "positive",
  READ_ONLY: "warning",
};

export function ScopeBadge({ scope }: { scope: RecordScope }) {
  return <Badge tone={TONES[scope]}>{RECORD_SCOPE_LABELS[scope]}</Badge>;
}
