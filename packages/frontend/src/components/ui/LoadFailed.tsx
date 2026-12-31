import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { WarnGlyph } from '@/components/ui/Badge';
import { apiErrorMessage } from '@/lib/api';

/**
 * In the place of a list or a panel's content that could not be loaded. Its empty state would say
 * there is nothing, which is another matter. `what` is what it shows: "templates". `compact` is the
 * one-line form for a panel that sits among others, or a dialog.
 */
export function LoadFailed({ what, error, onRetry, compact }: {
  what: string;
  error: unknown;
  onRetry: () => Promise<unknown>;
  compact?: boolean;
}) {
  // The reason stays while it is asked again, so the button is what says that something is happening.
  const [trying, setTrying] = useState(false);
  const retry = async () => {
    setTrying(true);
    try { await onRetry(); } finally { setTrying(false); }
  };

  const reason = apiErrorMessage(error, 'The server did not answer.');
  const button = (
    <Button variant="secondary" size="sm" onClick={() => void retry()} disabled={trying}>
      {trying ? 'Trying…' : 'Try again'}
    </Button>
  );

  if (compact) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 px-5 py-3.5">
        <p className="flex min-w-0 flex-1 basis-64 items-start gap-2 text-[13px] leading-5 text-muted-foreground">
          <WarnGlyph size={10} className="mt-[5px]" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-medium text-foreground">The {what} can't be shown right now.</span> {reason}
          </span>
        </p>
        {button}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      <p className="flex items-center gap-2 text-[13.5px] font-semibold text-foreground">
        <WarnGlyph size={10} />
        The {what} can't be shown right now
      </p>
      <p className="mt-1 mb-4 max-w-[60ch] text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
        {reason}
      </p>
      {button}
    </div>
  );
}
