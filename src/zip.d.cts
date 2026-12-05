export function readZipEntries(
  bytes: Buffer,
  options?: { regularFilesOnly?: boolean },
): Map<string, Buffer>;
