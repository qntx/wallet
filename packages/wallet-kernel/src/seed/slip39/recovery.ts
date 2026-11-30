import { equalBytes } from "@noble/ciphers/utils.js";

import { KernelError } from "../../errors.ts";
import { recoverSecret } from "./shamir.ts";
import type { ShareFields } from "./share.ts";

/** Incremental recovery state for a SLIP-39 share set. */
export type RecoveryProgress = {
  words: 20 | 33;
  groupThreshold: number;
  groupCount: number;
  groups: Array<{ index: number; threshold: number; collected: number }>;
  complete: boolean;
};

export type AddOutcome =
  | { status: "accepted"; progress: RecoveryProgress }
  | {
      status: "rejected";
      reason: "mismatch" | "duplicate" | "conflict" | "surplus" | "digest";
      progress?: RecoveryProgress | undefined;
    };

type Params = {
  identifier: number;
  extendable: boolean;
  iterationExponent: number;
  groupThreshold: number;
  groupCount: number;
  length: number;
};

type Group = {
  threshold: number;
  members: Map<number, Uint8Array>;
  secret: Uint8Array | undefined;
  complete: boolean;
  /** Total distinct member shares ever accepted — survives the completion wipe. */
  collected: number;
};

export type RecoveryEms = {
  ems: Uint8Array;
  identifier: number;
  extendable: boolean;
  iterationExponent: number;
};

function wipeGroup(group: Group): void {
  for (const value of group.members.values()) {
    value.fill(0);
  }
  group.members.clear();
  group.secret?.fill(0);
  group.secret = undefined;
}

export class RecoveryState {
  private params: Params | undefined;
  private readonly groups = new Map<number, Group>();
  private recoveredEms: Uint8Array | undefined;

  /**
   * Adds one decoded share. The input value is copied; ownership stays with the caller. A share
   * whose completion of a group or of the set fails the SLIP-39 digest is not added — the state is
   * unchanged.
   */
  add(fields: ShareFields): AddOutcome {
    const { params } = this;
    if (
      params !== undefined &&
      (fields.identifier !== params.identifier ||
        fields.extendable !== params.extendable ||
        fields.iterationExponent !== params.iterationExponent ||
        fields.groupThreshold !== params.groupThreshold ||
        fields.groupCount !== params.groupCount ||
        fields.value.length !== params.length)
    ) {
      return { status: "rejected", reason: "mismatch", progress: this.progress() };
    }
    let group = this.groups.get(fields.groupIndex);
    if (group !== undefined && fields.memberThreshold !== group.threshold) {
      return { status: "rejected", reason: "mismatch", progress: this.progress() };
    }
    if (this.recoveredEms !== undefined) {
      return { status: "rejected", reason: "surplus", progress: this.progress() };
    }
    const existing = group?.members.get(fields.memberIndex);
    if (existing !== undefined) {
      const same = equalBytes(existing, fields.value);
      return {
        status: "rejected",
        reason: same ? "duplicate" : "conflict",
        progress: this.progress(),
      };
    }
    if (group?.complete === true) {
      return { status: "rejected", reason: "surplus", progress: this.progress() };
    }
    if (
      group === undefined &&
      params !== undefined &&
      this.completeCount() >= params.groupThreshold
    ) {
      return { status: "rejected", reason: "surplus", progress: this.progress() };
    }
    if (group === undefined) {
      group = {
        threshold: fields.memberThreshold,
        members: new Map(),
        secret: undefined,
        complete: false,
        collected: 0,
      };
      this.groups.set(fields.groupIndex, group);
    }
    this.params ??= {
      identifier: fields.identifier,
      extendable: fields.extendable,
      iterationExponent: fields.iterationExponent,
      groupThreshold: fields.groupThreshold,
      groupCount: fields.groupCount,
      length: fields.value.length,
    };
    const copy = new Uint8Array(fields.value);
    group.members.set(fields.memberIndex, copy);
    group.collected += 1;
    if (group.members.size >= group.threshold && !group.complete) {
      if (!this.completeGroup(group)) {
        group.members.delete(fields.memberIndex);
        group.collected -= 1;
        copy.fill(0);
        return { status: "rejected", reason: "digest", progress: this.progress() };
      }
      if (this.completeCount() >= (this.params?.groupThreshold ?? 0) && !this.completeSet()) {
        // Roll the share back out: the set rejects it, the group returns to incomplete.
        group.members.delete(fields.memberIndex);
        group.collected -= 1;
        copy.fill(0);
        group.secret?.fill(0);
        group.secret = undefined;
        group.complete = false;
        return { status: "rejected", reason: "digest", progress: this.progress() };
      }
    }
    const progress = this.progress();
    if (progress === undefined) {
      throw new KernelError("integrity", "accepted share without recovery parameters");
    }
    return { status: "accepted", progress };
  }

  private completeCount(): number {
    let count = 0;
    for (const group of this.groups.values()) {
      if (group.complete) {
        count += 1;
      }
    }
    return count;
  }

  /** Runs the member-level recovery of a complete group; false when the digest fails. */
  private completeGroup(group: Group): boolean {
    const shares = [...group.members.entries()]
      .sort(([a], [b]) => a - b)
      .slice(0, group.threshold)
      .map(([x, y]) => ({ x, y }));
    const secret = recoverSecret(group.threshold, shares);
    if (secret === undefined) {
      return false;
    }
    group.secret = secret;
    group.complete = true;
    return true;
  }

  /** Runs the group-level recovery once GT groups are complete; false when the digest fails. */
  private completeSet(): boolean {
    const complete = [...this.groups.entries()]
      .filter(([, group]) => group.complete)
      .sort(([a], [b]) => a - b)
      .slice(0, this.params?.groupThreshold ?? 0);
    const shares = complete.map(([x, group]) => {
      if (group.secret === undefined) {
        throw new KernelError("integrity", "complete group without a recovered secret");
      }
      return { x, y: group.secret };
    });
    const ems = recoverSecret(this.params?.groupThreshold ?? 0, shares);
    if (ems === undefined) {
      return false;
    }
    this.recoveredEms = ems;
    // The EMS exists: no member value or group secret is needed any longer, in any group.
    for (const group of this.groups.values()) {
      wipeGroup(group);
    }
    return true;
  }

  progress(): RecoveryProgress | undefined {
    const { params } = this;
    if (params === undefined) {
      return undefined;
    }
    return {
      words: params.length === 16 ? 20 : 33,
      groupThreshold: params.groupThreshold,
      groupCount: params.groupCount,
      groups: [...this.groups.entries()]
        .map(([index, group]) => ({
          index,
          threshold: group.threshold,
          collected: group.complete ? Math.max(group.threshold, group.collected) : group.collected,
        }))
        .sort((a, b) => a.index - b.index),
      complete: this.recoveredEms !== undefined,
    };
  }

  /** The recovered EMS and public parameters, once complete. The EMS is a copy. */
  ems(): RecoveryEms | undefined {
    const { params } = this;
    const ems = this.recoveredEms;
    if (params === undefined || ems === undefined) {
      return undefined;
    }
    return {
      ems: new Uint8Array(ems),
      identifier: params.identifier,
      extendable: params.extendable,
      iterationExponent: params.iterationExponent,
    };
  }

  wipe(): void {
    for (const group of this.groups.values()) {
      wipeGroup(group);
    }
    this.groups.clear();
    this.recoveredEms?.fill(0);
    this.recoveredEms = undefined;
    this.params = undefined;
  }
}
