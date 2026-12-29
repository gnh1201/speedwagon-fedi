import { createRemoteJWKSet, errors, jwtVerify } from "jose";

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Verifies the JWT Cloudflare Access attaches to requests it let through, and returns the
 * administrator's email. Null means the request did not come through Access.
 */
export async function verifyAccess(request: Request, issuer: string, audience: string): Promise<string | null> {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !issuer || !audience) return null;
  let keys = keySets.get(issuer);
  if (keys === undefined) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keySets.set(issuer, keys);
  }
  try {
    const { payload } = await jwtVerify(token, keys, { issuer, audience, algorithms: ["RS256"] });
    return typeof payload.email === "string" && payload.email !== "" ? payload.email : null;
  } catch (error) {
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
}
