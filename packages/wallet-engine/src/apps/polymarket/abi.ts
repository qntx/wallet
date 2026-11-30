/**
 * Hand-rolled ABI codec for the pinned Polymarket contracts. The viem function-level codec
 * (`encodeFunctionData`/`decodeFunctionResult`) costs ~10 kB gzipped in the host bundle, and every
 * call here is fixed-shape, so the words assemble directly — the discipline `wallets.ts` and
 * `enable.ts` already follow. Selectors are pinned literals (`cast sig` of the signature in each
 * comment); byte-exactness is proven by the byte-binding tests against
 * vectors/chains/polymarket-calls.json, which the `@polymarket/client` SDK produces.
 */
import { PolymarketError } from "./errors.ts";

/** A word left-padded — uint256, bool, and offset/length values. */
export const word = (value: bigint): string => value.toString(16).padStart(64, "0");
/** An address word, left-padded. */
export const addressWord = (address: `0x${string}`): string =>
  address.slice(2).toLowerCase().padStart(64, "0");
/** A bytes32 word — already full width. */
export const bytes32Word = (hex: `0x${string}`): string => hex.slice(2).toLowerCase();
/** A fixed bytesN word — right-padded, unlike every other static type. */
const bytesNWord = (hex: `0x${string}`): string => hex.slice(2).toLowerCase().padEnd(64, "0");

const data = (selector: string, words: string): `0x${string}` => `0x${selector}${words}`;

/* `approve(address,uint256)` — exact amounts; a non-zero overwrite is refused by the tokens. */
export const approveData = (spender: `0x${string}`, amount: bigint): `0x${string}` =>
  data("095ea7b3", addressWord(spender) + word(amount));

/* `transfer(address,uint256)`. */
export const transferData = (to: `0x${string}`, amount: bigint): `0x${string}` =>
  data("a9059cbb", addressWord(to) + word(amount));

/* `setApprovalForAll(address,bool)`. */
export const setApprovalForAllData = (operator: `0x${string}`, approved: boolean): `0x${string}` =>
  data("a22cb465", addressWord(operator) + word(approved ? 1n : 0n));

/* `wrap(address,address,uint256)` / `unwrap(address,address,uint256)` share their shape. */
const rampData = (
  selector: string,
  asset: `0x${string}`,
  to: `0x${string}`,
  amount: bigint,
): `0x${string}` => data(selector, addressWord(asset) + addressWord(to) + word(amount));
export const wrapData = (asset: `0x${string}`, to: `0x${string}`, amount: bigint): `0x${string}` =>
  rampData("62355638", asset, to, amount);
export const unwrapData = (
  asset: `0x${string}`,
  to: `0x${string}`,
  amount: bigint,
): `0x${string}` => rampData("8cc7104f", asset, to, amount);

/* The dynamic uint256[] tail every binary CTF op carries: length 2, then the indexSets 1 and 2. */
const BINARY_PARTITION = `${word(2n)}${word(1n)}${word(2n)}`;

/* `redeemPositions(address,bytes32,bytes32,uint256[])` — the array head word is the offset 0x80
   (four head words), the tail follows the head. */
export const redeemPositionsData = (
  collateral: `0x${string}`,
  parentCollectionId: `0x${string}`,
  conditionId: `0x${string}`,
): `0x${string}` =>
  data(
    "01b7037c",
    addressWord(collateral) +
      bytes32Word(parentCollectionId) +
      bytes32Word(conditionId) +
      word(128n) +
      BINARY_PARTITION,
  );

/* `mergePositions(address,bytes32,bytes32,uint256[],uint256)` — offset 0xa0 (five head words). */
export const mergePositionsData = (
  collateral: `0x${string}`,
  parentCollectionId: `0x${string}`,
  conditionId: `0x${string}`,
  amount: bigint,
): `0x${string}` =>
  data(
    "9e7212ad",
    addressWord(collateral) +
      bytes32Word(parentCollectionId) +
      bytes32Word(conditionId) +
      word(160n) +
      word(amount) +
      BINARY_PARTITION,
  );

/* `redeem(bytes31,uint256,uint256)` — the V2 Router, one call per non-zero outcome. */
export const redeemV2Data = (
  conditionId31: `0x${string}`,
  outcomeIndex: bigint,
  amount: bigint,
): `0x${string}` => data("d217a3cc", bytesNWord(conditionId31) + word(outcomeIndex) + word(amount));

/* `merge(bytes31,uint256)`. */
export const mergeV2Data = (conditionId31: `0x${string}`, amount: bigint): `0x${string}` =>
  data("5b63685e", bytesNWord(conditionId31) + word(amount));

/* `balanceOfBatch(address[],uint256[])` — two dynamic arrays, heads are their byte offsets. */
export const balanceOfBatchData = (
  owners: ReadonlyArray<`0x${string}`>,
  ids: ReadonlyArray<bigint>,
): `0x${string}` => {
  const ownersTail = word(BigInt(owners.length)) + owners.map(addressWord).join("");
  const idsTail = word(BigInt(ids.length)) + ids.map(word).join("");
  /* The head is two words; the ids tail starts after the owners tail. */
  const idsOffset = 64 + ownersTail.length / 2;
  return data("4e1273f4", word(64n) + word(BigInt(idsOffset)) + ownersTail + idsTail);
};

/* Read calldata — selectors pinned from `cast sig` of the comment signatures. */
export const balanceOfData = (owner: `0x${string}`): `0x${string}` =>
  data("70a08231", addressWord(owner)); // balanceOf(address)
export const allowanceData = (owner: `0x${string}`, spender: `0x${string}`): `0x${string}` =>
  data("dd62ed3e", addressWord(owner) + addressWord(spender)); // allowance(address,address)
export const balanceOf1155Data = (owner: `0x${string}`, id: bigint): `0x${string}` =>
  data("00fdd58e", addressWord(owner) + word(id)); // balanceOf(address,uint256)
export const pausedData = (asset: `0x${string}`): `0x${string}` =>
  data("2e48152c", addressWord(asset)); // paused(address)
export const NONCE_DATA = data("affed0e0", ""); // nonce()
export const collectionIdData = (
  parentCollectionId: `0x${string}`,
  conditionId: `0x${string}`,
  indexSet: bigint,
): `0x${string}` =>
  data("856296f7", bytes32Word(parentCollectionId) + bytes32Word(conditionId) + word(indexSet)); // getCollectionId(bytes32,bytes32,uint256)
export const positionIdData = (
  collateral: `0x${string}`,
  collectionId: `0x${string}`,
): `0x${string}` => data("39dd7530", addressWord(collateral) + bytes32Word(collectionId)); // getPositionId(address,bytes32)
export const payoutDenominatorData = (conditionId: `0x${string}`): `0x${string}` =>
  data("dd34de67", bytes32Word(conditionId)); // payoutDenominator(bytes32)
export const payoutNumeratorData = (conditionId: `0x${string}`, index: bigint): `0x${string}` =>
  data("0504c814", bytes32Word(conditionId) + word(index)); // payoutNumerators(bytes32,uint256)
export const resultData = (conditionId31: `0x${string}`): `0x${string}` =>
  data("e4939c77", bytesNWord(conditionId31)); // getResult(bytes31)
export const payoutData = (positionId: bigint, amount: bigint): `0x${string}` =>
  data("4c619e4c", word(positionId) + word(amount)); // getPayout(uint256,uint256)
export const isApprovedForAllData = (
  owner: `0x${string}`,
  operator: `0x${string}`,
): `0x${string}` => data("e985e9c5", addressWord(owner) + addressWord(operator)); // isApprovedForAll(address,address)

const malformed = (what: string, detail: string): PolymarketError =>
  new PolymarketError("malformed", `${what} answered ${detail}`);

/** A one-word return (uint256, bytes32) — strict: exactly 32 bytes. */
export const decodeWord = (hex: `0x${string}`, what: string): `0x${string}` => {
  if (hex.length !== 66) {
    throw malformed(what, `${String((hex.length - 2) / 2)} bytes, not one word`);
  }
  return hex;
};

/** A uint256 return. */
export const decodeUint = (hex: `0x${string}`, what: string): bigint =>
  BigInt(decodeWord(hex, what));

/** A bool return — anything but 0/1 is malformed. */
export const decodeBool = (hex: `0x${string}`, what: string): boolean => {
  const value = decodeUint(hex, what);
  if (value > 1n) {
    throw malformed(what, "a non-boolean word");
  }
  return value === 1n;
};

/**
 * A `uint256[]` return — strict: the offset must point at the length word (0x20, the single dynamic
 * value), and the body must be exactly length + elements.
 */
export const decodeUintArray = (hex: `0x${string}`, what: string): ReadonlyArray<bigint> => {
  const body = hex.slice(2);
  if (body.length < 128 || body.length % 64 !== 0) {
    throw malformed(what, "a truncated or ragged array encoding");
  }
  if (BigInt(`0x${body.slice(0, 64)}`) !== 32n) {
    throw malformed(what, "an unexpected array offset");
  }
  const length = Number(BigInt(`0x${body.slice(64, 128)}`));
  if (body.length !== 128 + length * 64) {
    throw malformed(what, "an element count that disagrees with the length word");
  }
  return Array.from({ length }, (_, i) => BigInt(`0x${body.slice(128 + i * 64, 192 + i * 64)}`));
};
