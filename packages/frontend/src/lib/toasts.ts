/**
 * For a toast that leaves somebody something to do, such as a command to run or a file to delete. The work it comes
 * after can take long enough to look elsewhere, so it stays until it is closed.
 */
export const UNTIL_CLOSED = { duration: Infinity, closeButton: true } as const;
