import crypto from 'node:crypto';

export interface NodeTlsCertificate {
  certPem: string;
  certDer: Buffer;
  fingerprintSha256: string;
  /** SPKI (SubjectPublicKeyInfo DER) sha256 hex */
  spkiSha256: string;
  publicKeyPem: string;
}

function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

const OID_ED25519 = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]);
const ALG_ED25519 = derSeq(OID_ED25519);

function extractRawEd25519PublicKey(publicKeyPem: string): Buffer {
  const spki = crypto.createPublicKey(publicKeyPem).export({ format: 'der', type: 'spki' });
  // Ed25519 SPKI is 12-byte header (30 2a 30 05 06 03 2b 65 70 03 21 00) + 32-byte raw key
  if (spki.length !== 44 || spki[0] !== 0x30 || spki[9] !== 0x03 || spki[10] !== 0x21) {
    throw new Error('Expected Ed25519 public key for node TLS certificate');
  }
  return spki.subarray(12);
}

function rawEd25519PublicKeyToPem(raw32: Buffer): string {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw32]);
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }).export({ format: 'pem', type: 'spki' }).toString('utf8');
}

function utcTime(yymmddhhmmssZ: string): Buffer {
  return derTlv(0x17, Buffer.from(yymmddhhmmssZ, 'ascii'));
}

function nameCn(cn: string): Buffer {
  const c = Buffer.from(cn, 'utf8');
  return derSeq(derSet(derSeq(derTlv(0x06, Buffer.from([0x55, 0x04, 0x03])), derTlv(0x0c, c))));
}

/**
 * Deterministic self-signed Ed25519 X.509 certificate bound to the node's Ed25519 identity key.
 * The certificate public key equals the SAS-paired node identity public key, so peer pinning reduces
 * to verifying cert publicKey === pairedPublicKey.
 */
export function deriveNodeTlsCertificate(publicKeyPem: string, privateKeyPem: string, commonName = 'pig-node'): NodeTlsCertificate {
  const rawPub = extractRawEd25519PublicKey(publicKeyPem);
  const digest = crypto.createHash('sha256').update(rawPub).digest();
  const serialBytes = Buffer.from(digest.subarray(0, 16));
  serialBytes[0] = (serialBytes[0] & 0x7f) | 0x40;

  const version = derTlv(0xa0, Buffer.from([0x02, 0x01, 0x02]));
  const serial = derTlv(0x02, serialBytes);
  const issuer = nameCn(commonName);
  const validity = derSeq(utcTime('260101000000Z'), utcTime('360101000000Z'));
  const subject = nameCn(commonName);
  const spki = Buffer.concat([ALG_ED25519, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), rawPub]))]);
  const spkiSeq = derSeq(spki);

  // BasicConstraints critical CA:TRUE
  const basicConstraintsExt = derSeq(
    derTlv(0x06, Buffer.from([0x55, 0x1d, 0x13])),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, Buffer.from('30030101ff', 'hex')),
  );
  // SubjectAltName dNSName:commonName
  const sanInner = derTlv(0x82, Buffer.from(commonName, 'ascii'));
  const sanExt = derSeq(
    derTlv(0x06, Buffer.from([0x55, 0x1d, 0x11])),
    derTlv(0x04, derSeq(sanInner)),
  );
  const extensions = derTlv(0xa3, derSeq(basicConstraintsExt, sanExt));

  const tbs = derSeq(version, serial, ALG_ED25519, issuer, validity, subject, spkiSeq, extensions);
  const signature = crypto.sign(null, tbs, privateKeyPem);
  const sigBitString = derTlv(0x03, Buffer.concat([Buffer.from([0x00]), signature]));
  const certDer = derSeq(tbs, ALG_ED25519, sigBitString);

  const x509 = new crypto.X509Certificate(certDer);
  return {
    certDer,
    certPem: x509.toString(),
    fingerprintSha256: crypto.createHash('sha256').update(certDer).digest('hex'),
    spkiSha256: crypto.createHash('sha256').update(x509.publicKey.export({ format: 'der', type: 'spki' })).digest('hex'),
    publicKeyPem: rawEd25519PublicKeyToPem(rawPub),
  };
}

export function verifyNodeCertMatchesIdentity(certPem: string, expectedPublicKeyPem: string): { ok: boolean; reason?: string } {
  try {
    const cert = new crypto.X509Certificate(certPem);
    const certKeyDer = cert.publicKey.export({ format: 'der', type: 'spki' });
    const idKeyDer = crypto.createPublicKey(expectedPublicKeyPem).export({ format: 'der', type: 'spki' });
    if (!certKeyDer.equals(idKeyDer)) return { ok: false, reason: 'cert_public_key_mismatch' };
    const now = Date.now();
    if (now < Date.parse(cert.validFromDate?.toISOString?.() || cert.validFrom) || now > Date.parse(cert.validToDate?.toISOString?.() || cert.validTo)) {
      return { ok: false, reason: 'cert_expired_or_not_yet_valid' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message || 'invalid_cert' };
  }
}
