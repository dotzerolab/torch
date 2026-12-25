// Certificate checks. The import sends a key over https; with `NODE_TLS_REJECT_UNAUTHORIZED=0` every https request of this
// process, the client of the source included, would accept any certificate, so the key could go to an impostor.

/** True when this process was started with certificate checks turned off. */
export const tlsChecksOff = (env: Record<string, string | undefined> = process.env): boolean =>
  env.NODE_TLS_REJECT_UNAUTHORIZED === '0';
