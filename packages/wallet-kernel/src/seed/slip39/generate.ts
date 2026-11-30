import { KernelError } from "../../errors.ts";
import type { Random } from "../../platform.ts";
import { splitSecret } from "./shamir.ts";
import type { ShareFields } from "./share.ts";

/**
 * SplitEms: group-level split of the EMS first, then member splits per group in order — the
 * reference implementation's draw order, so a fixed random tape reproduces its shares exactly.
 */
export type GroupConfig = { threshold: number; count: number };

function invalid(message: string): never {
  throw new KernelError("invalid-input", message);
}

export function validateGroupConfig(groupThreshold: number, groups: GroupConfig[]): void {
  if (!Number.isInteger(groupThreshold) || groupThreshold < 1) {
    invalid("group threshold must be a positive integer");
  }
  if (groups.length === 0 || groups.length > 16) {
    invalid("group count must be between 1 and 16");
  }
  if (groupThreshold > groups.length) {
    invalid("group threshold must not exceed the number of groups");
  }
  for (const group of groups) {
    if (!Number.isInteger(group.threshold) || group.threshold < 1) {
      invalid("member threshold must be a positive integer");
    }
    if (!Number.isInteger(group.count) || group.count < 1 || group.count > 16) {
      invalid("member count must be between 1 and 16");
    }
    if (group.threshold > group.count) {
      invalid("member threshold must not exceed the member count");
    }
    if (group.threshold === 1 && group.count > 1) {
      invalid("multiple member shares with member threshold 1 are not allowed");
    }
  }
}

/** Random 15-bit identifier: u16be(random(2)) & 0x7fff — the reference draw, 2 bytes. */
export function randomIdentifier(random: Random): number {
  const bytes = random(2);
  // oxlint-disable-next-line eslint/no-bitwise
  const id = (((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0)) & 0x7fff;
  bytes.fill(0);
  return id;
}

export type SplitEmsInput = {
  ems: Uint8Array;
  identifier: number;
  extendable: boolean;
  iterationExponent: number;
  groupThreshold: number;
  groups: GroupConfig[];
};

/**
 * EMS → per group, per member share field sets. Throws KernelError("invalid-input") on a bad
 * config. The EMS is copied into the shares; the caller keeps ownership of the input.
 */
export function splitEms(input: SplitEmsInput, random: Random): ShareFields[][] {
  const { ems, identifier, extendable, iterationExponent, groupThreshold, groups } = input;
  validateGroupConfig(groupThreshold, groups);
  if (ems.length !== 16 && ems.length !== 32) {
    invalid("encrypted master secret must be 16 or 32 bytes");
  }
  if (!Number.isInteger(iterationExponent) || iterationExponent < 0 || iterationExponent > 15) {
    invalid("iteration exponent must be between 0 and 15");
  }
  if (!Number.isInteger(identifier) || identifier < 0 || identifier > 0x7fff) {
    invalid("identifier must be a 15-bit integer");
  }
  const groupShares = splitSecret(groupThreshold, groups.length, ems, random);
  try {
    return groups.map((group, groupIndex) => {
      const groupSecret = groupShares[groupIndex]?.y;
      if (groupSecret === undefined) {
        throw new KernelError("integrity", "missing group share");
      }
      const memberShares = splitSecret(group.threshold, group.count, groupSecret, random);
      // Ownership of each member value passes to the returned fields.
      const fields = memberShares.map((member) => ({
        identifier,
        extendable,
        iterationExponent,
        groupIndex,
        groupThreshold,
        groupCount: groups.length,
        memberIndex: member.x,
        memberThreshold: group.threshold,
        value: member.y,
      }));
      return fields;
    });
  } finally {
    for (const share of groupShares) {
      share.y.fill(0);
    }
  }
}
