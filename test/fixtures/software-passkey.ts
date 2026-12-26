import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

// Real ES256 signatures and CBOR attestation, without browser hardware or provider calls.
export function softwarePasskey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const id = randomBytes(32), rawId = id.toString("base64url");
  const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest();
  const client = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const data = (rp: string, flags: number, counter: number) => {
    const count = Buffer.alloc(4); count.writeUInt32BE(counter);
    return Buffer.concat([hash(rp), Buffer.from([flags]), count]);
  };
  return {
    register(challenge: string, origin: string, rp = new URL(origin).hostname, verified = true) {
      const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
      const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
      const authData = Buffer.concat([data(rp, verified ? 0x45 : 0x41, 0), Buffer.alloc(16), length, id, cose]);
      const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
      return { id: rawId, rawId, type: "public-key" as const, clientExtensionResults: {}, response: {
        clientDataJSON: client("webauthn.create", challenge, origin).toString("base64url"), attestationObject: Buffer.from(attestation).toString("base64url"), transports: ["internal"] } };
    },
    authenticate(challenge: string, origin: string, counter = 1, rp = new URL(origin).hostname, verified = true) {
      const clientDataJSON = client("webauthn.get", challenge, origin), authenticatorData = data(rp, verified ? 0x05 : 0x01, counter);
      const signature = sign("sha256", Buffer.concat([authenticatorData, hash(clientDataJSON)]), privateKey);
      return { id: rawId, rawId, type: "public-key" as const, clientExtensionResults: {}, response: {
        clientDataJSON: clientDataJSON.toString("base64url"), authenticatorData: authenticatorData.toString("base64url"), signature: signature.toString("base64url"), userHandle: Buffer.from("owner").toString("base64url") } };
    },
  };
}
