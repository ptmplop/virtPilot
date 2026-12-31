/**
 * A template or an ISO. It goes by its file name and its storage directory together, as two
 * directories can each hold one of the same name.
 */
export interface SourceFile {
  filename: string;
  storageDirId: string;
}

/** What one goes by where a page needs a single value: a list's key, the option picked in a field. */
export const sourceKey = (file: SourceFile): string => `${file.storageDirId}/${file.filename}`;

/** Whether another in the list is called the same, so that only its storage directory tells the two apart. */
export function hasNamesake<T extends SourceFile & { name: string }>(file: T, all: readonly T[]): boolean {
  return all.some((other) => other.name === file.name && sourceKey(other) !== sourceKey(file));
}
