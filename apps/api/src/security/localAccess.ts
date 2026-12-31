import { isIP } from "node:net";

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    (isIP(hostname) === 4 && hostname.startsWith("127."))
  );
}

/**
 * Explains why a request must be refused, or returns null when it is allowed.
 *
 * Binding to loopback does not keep websites out: a browser on this machine can
 * reach the API on behalf of any page it has open.
 */
export function rejectForeignRequest(
  headers: { host?: string; origin?: string },
  bindHost: string,
): string | null {
  const host = headers.host ? hostnameOf(`http://${headers.host}`) : null;
  // A website can point its own domain name at this machine, but not an IP address.
  const hostAllowed =
    host !== null &&
    (isLoopback(host) || isIP(host) !== 0 || host === bindHost.toLowerCase());
  if (!hostAllowed) {
    return "request host is not allowed";
  }

  if (headers.origin !== undefined) {
    const origin = hostnameOf(headers.origin);
    if (origin === null || !(isLoopback(origin) || origin === host)) {
      return "request origin is not allowed";
    }
  }
  return null;
}
