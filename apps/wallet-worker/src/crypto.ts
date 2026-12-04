import { createDecipheriv, createHmac, scryptSync } from "node:crypto";

const ALGO = "aes-256-gcm";

function masterKeyBytes(masterKey: string): Buffer {
  const trimmed = masterKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  return scryptSync(trimmed, "cad-master-v1", 32);
}

export function decryptSecret(payload: string, masterKey: string): string {
  const [ver, ivB64, tagB64, dataB64] = payload.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("invalid ciphertext");
  }
  const key = masterKeyBytes(masterKey);
  const decipher = createDecipheriv(
    ALGO,
    key,
    Buffer.from(ivB64, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final(),
  ]);
  return dec.toString("utf8");
}

export function hmacSha256(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function hmacSha512(secret: string, payload: string): string {
  return createHmac("sha512", secret).update(payload).digest("hex");
}
