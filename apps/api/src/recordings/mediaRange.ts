import path from "node:path";

const contentTypes: Record<string, string> = {
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
};

export type ByteRange = { start: number; end: number };

export function mediaContentType(mediaPath: string): string {
  return (
    contentTypes[path.extname(mediaPath).toLowerCase()] ??
    "application/octet-stream"
  );
}

/**
 * Resolves a single-range header against a file size. Returns null when the
 * whole file should be sent, which includes malformed and multi-range headers.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | "unsatisfiable" | null {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match || (match[1] === "" && match[2] === "")) {
    return null;
  }

  if (match[1] === "") {
    const suffixLength = Number(match[2]);
    return suffixLength === 0 || size === 0
      ? "unsatisfiable"
      : { start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] === "" ? Infinity : Number(match[2]);
  if (requestedEnd < start) {
    return null;
  }
  return start >= size
    ? "unsatisfiable"
    : { start, end: Math.min(requestedEnd, size - 1) };
}
