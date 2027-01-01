/** How far something is, or, without a percentage to give, that it goes on. */
export function ProgressBar({ pct, indeterminate = false }: { pct?: number; indeterminate?: boolean }) {
  return (
    <div className="relative h-[5px] w-full overflow-hidden rounded-[2px] bg-gauge-track">
      {indeterminate ? (
        <div className="absolute inset-y-0 left-0 w-1/3 animate-[vp-progress_1.4s_ease-in-out_infinite] bg-[#4F7CAC] dark:bg-[#86AEDA]" />
      ) : (
        <div
          className="h-full bg-[#4F7CAC] transition-[width] duration-200 dark:bg-[#86AEDA]"
          style={{ width: `${pct ?? 0}%` }}
        />
      )}
    </div>
  );
}
