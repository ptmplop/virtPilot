import type { ReactNode } from 'react';
import { WarnGlyph } from '@/components/ui/Badge';

/**
 * What is wrong with the table row above it, in full. A row of its own, with no rule between the two:
 * in the name's cell, a table that has run out of width squeezes it to a word per line.
 */
export function ProblemRow({ columns, problems, children }: {
  columns: number;
  problems: readonly string[];
  /** What can be done about it, under the words. */
  children?: ReactNode;
}) {
  if (problems.length === 0) return null;
  return (
    <tr className="!border-t-0">
      <td colSpan={columns} className="px-5 pb-3">
        {problems.map((p) => (
          <p key={p} className="flex max-w-[min(80ch,calc(100vw-5rem))] items-start gap-1.5 text-[12px] leading-[1.45] text-amber-800 dark:text-amber-200">
            <WarnGlyph className="mt-[3px] shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{p}</span>
          </p>
        ))}
        {children}
      </td>
    </tr>
  );
}
