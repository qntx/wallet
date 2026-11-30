/** The scan's Solana wire cap — legacy/v0's network MTU; larger v1 wires are unsupported. */
export const RISK_SCAN_TRANSACTION_MAX_BYTES = 1232;
/** Base58 inflates 1232 bytes to at most ~1688 characters; 1700 bounds the string before decoding. */
export const RISK_SCAN_TRANSACTION_MAX_CHARS = 1700;
