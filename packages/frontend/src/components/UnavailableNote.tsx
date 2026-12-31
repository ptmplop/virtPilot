import { Callout } from '@/components/ui/Callout';

/** Above a list that some storage directories could not be read for: why, a sentence for each of them. */
export function UnavailableNote({ reasons }: { reasons: readonly string[] }) {
  if (reasons.length === 0) return null;
  return (
    <Callout tone="warn" lead="This list is not complete." className="mb-5">
      {reasons.join(' ')}
    </Callout>
  );
}
