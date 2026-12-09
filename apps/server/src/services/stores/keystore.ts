import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import forge from "node-forge";

/**
 * An Android upload key, made here so nobody needs Java or keytool: an RSA
 * key and a self-signed certificate, in a PKCS#12 keystore that Gradle reads.
 * Google Play re-signs the app with its own key (Play App Signing); this one
 * only proves an upload came from the team. It is kept in the team's Vault.
 *
 * PKCS#12 has one password for the store and the key, so both secrets get the
 * same value.
 */
export interface UploadKeystore {
  /** The keystore file, base64. */
  keystore: string;
  password: string;
  alias: string;
  /** For Play Console (App integrity) and anything that asks for the upload certificate. */
  sha1: string;
  sha256: string;
  validUntil: string;
}

export function makeUploadKeystore(
  input: { commonName: string; organization?: string },
  now = new Date(),
): UploadKeystore {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  const cert = forge.pki.createCertificate();
  cert.publicKey = publicKey;
  // Positive and unique.
  cert.serialNumber = `01${randomBytes(15).toString("hex")}`;
  cert.validity.notBefore = new Date(now.getTime() - 60_000);
  // Google Play asks for a key valid well beyond 2033: 30 years.
  const until = new Date(now);
  until.setUTCFullYear(until.getUTCFullYear() + 30);
  cert.validity.notAfter = until;
  const subject = [
    { name: "commonName", value: input.commonName.slice(0, 64) || "Upload key" },
    ...(input.organization
      ? [{ name: "organizationName", value: input.organization.slice(0, 64) }]
      : []),
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(key, forge.md.sha256.create());

  const alias = "upload";
  const password = randomBytes(24).toString("base64url");
  const p12 = forge.pkcs12.toPkcs12Asn1(key, [cert], password, {
    algorithm: "3des",
    friendlyName: alias,
    generateLocalKeyId: true,
  });
  const der = Buffer.from(forge.asn1.toDer(p12).getBytes(), "binary");
  const certDer = Buffer.from(
    forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(),
    "binary",
  );
  const fingerprint = (algorithm: "sha1" | "sha256") =>
    (createHash(algorithm).update(certDer).digest("hex").toUpperCase().match(/.{2}/g) ?? []).join(
      ":",
    );
  return {
    keystore: der.toString("base64"),
    password,
    alias,
    sha1: fingerprint("sha1"),
    sha256: fingerprint("sha256"),
    validUntil: until.toISOString(),
  };
}
