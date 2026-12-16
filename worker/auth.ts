const BEARER_PATTERN = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/;
const DUMMY_SECRET = "excalidraw-mcp-auth-dummy-secret";

export type BearerAuthResult =
  | { ok: true }
  | {
      ok: false;
      reason: "NOT_CONFIGURED" | "MISSING_OR_MALFORMED" | "MISMATCH";
    };

export const extractBearerToken = (
  authorizationHeader: string | null,
): string | null => {
  if (!authorizationHeader) {
    return null;
  }
  const match = BEARER_PATTERN.exec(authorizationHeader);
  return match ? match[1] : null;
};

const sha256 = async (value: string): Promise<Uint8Array> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return new Uint8Array(digest);
};

const constantTimeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
};

export const verifyBearerAuth = async (
  authorizationHeader: string | null,
  configuredKey: string | undefined,
): Promise<BearerAuthResult> => {
  const hasConfiguredKey =
    typeof configuredKey === "string" && configuredKey.length > 0;
  const candidate = extractBearerToken(authorizationHeader);

  const [candidateDigest, configuredDigest] = await Promise.all([
    sha256(candidate ?? DUMMY_SECRET),
    sha256(hasConfiguredKey ? configuredKey : DUMMY_SECRET),
  ]);
  const matches = constantTimeEqual(candidateDigest, configuredDigest);

  if (!hasConfiguredKey) {
    return { ok: false, reason: "NOT_CONFIGURED" };
  }
  if (!candidate) {
    return { ok: false, reason: "MISSING_OR_MALFORMED" };
  }
  return matches ? { ok: true } : { ok: false, reason: "MISMATCH" };
};
