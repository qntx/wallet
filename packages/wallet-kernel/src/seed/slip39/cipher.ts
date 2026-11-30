import { utf8ToBytes } from "@noble/hashes/utils.js";

import type { Pbkdf2 } from "../../platform.ts";

/**
 * The SLIP-39 Feistel cipher over the master secret (even length, here 16 or 32 bytes). Round F(i,
 * R) = PBKDF2-HMAC-SHA256(password = byte i ‖ passphrase, salt = (ext ? "" : "shamir" ‖ id u16be) ‖
 * R, iterations 2500 << e, dkLen n/2), 4 rounds.
 */
const CUSTOMIZATION_ORIG = utf8ToBytes("shamir");

function saltOf(identifier: number, extendable: boolean): Uint8Array {
  if (extendable) {
    return new Uint8Array();
  }
  const salt = new Uint8Array(CUSTOMIZATION_ORIG.length + 2);
  salt.set(CUSTOMIZATION_ORIG, 0);
  // oxlint-disable eslint/no-bitwise -- identifier is 15 bits, big-endian u16
  salt[CUSTOMIZATION_ORIG.length] = (identifier >> 8) & 0xff;
  salt[CUSTOMIZATION_ORIG.length + 1] = identifier & 0xff;
  // oxlint-enable eslint/no-bitwise
  return salt;
}

async function crypt(
  input: Uint8Array,
  passphrase: Uint8Array,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
  rounds: number[],
  pbkdf2: Pbkdf2,
): Promise<Uint8Array> {
  const half = input.length / 2;
  let l = input.slice(0, half);
  let r = input.slice(half);
  const salt = saltOf(identifier, extendable);
  const iterations = 2500 * 2 ** iterationExponent;
  try {
    for (const i of rounds) {
      const password = new Uint8Array(passphrase.length + 1);
      password[0] = i;
      password.set(passphrase, 1);
      const saltRound = new Uint8Array(salt.length + r.length);
      saltRound.set(salt, 0);
      saltRound.set(r, salt.length);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Feistel rounds are inherently sequential
      const f = await pbkdf2("sha256", password, saltRound, iterations, half);
      password.fill(0);
      saltRound.fill(0);
      const nextR = new Uint8Array(half);
      for (let byte = 0; byte < half; byte++) {
        // oxlint-disable-next-line eslint/no-bitwise
        nextR[byte] = (l[byte] ?? 0) ^ (f[byte] ?? 0);
      }
      f.fill(0);
      l.fill(0);
      l = r;
      r = nextR;
    }
    const out = new Uint8Array(input.length);
    out.set(r, 0);
    out.set(l, half);
    return out;
  } finally {
    l.fill(0);
    r.fill(0);
    salt.fill(0);
  }
}

/** Encrypt(MS, passphrase, e, id, ext) → EMS. Does not take ownership of the inputs. */
export async function encrypt(
  masterSecret: Uint8Array,
  passphrase: Uint8Array,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
  pbkdf2: Pbkdf2,
): Promise<Uint8Array> {
  return crypt(
    masterSecret,
    passphrase,
    iterationExponent,
    identifier,
    extendable,
    [0, 1, 2, 3],
    pbkdf2,
  );
}

/** Decrypt(EMS, passphrase, e, id, ext) → MS. Does not take ownership of the inputs. */
export async function decrypt(
  ems: Uint8Array,
  passphrase: Uint8Array,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
  pbkdf2: Pbkdf2,
): Promise<Uint8Array> {
  return crypt(ems, passphrase, iterationExponent, identifier, extendable, [3, 2, 1, 0], pbkdf2);
}
