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
   * Adds one decoded share. The input value is copied; ownership stays with the caller. The state
   * is unchanged on every rejection.
   */
  add(fields: ShareFields): AddOutcome {
    const priorParams = this.params;
    if (
      priorParams !== undefined &&
      (fields.identifier !== priorParams.identifier ||
        fields.extendable !== priorParams.extendable ||
        fields.iterationExponent !== priorParams.iterationExponent ||
        fields.groupThreshold !== priorParams.groupThreshold ||
        fields.groupCount !== priorParams.groupCount ||
        fields.value.length !== priorParams.length)
    ) {
      return { status: "rejected", reason: "mismatch", progress: this.progress() };
    }
    const group = this.groups.get(fields.groupIndex);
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
      priorParams !== undefined &&
      this.completeCount() >= priorParams.groupThreshold
    ) {
      return { status: "rejected", reason: "surplus", progress: this.progress() };
    }
    const params = this.params ?? {
      identifier: fields.identifier,
      extendable: fields.extendable,
      iterationExponent: fields.iterationExponent,
      groupThreshold: fields.groupThreshold,
      groupCount: fields.groupCount,
      length: fields.value.length,
    };
    const created = group === undefined;
    const targetGroup: Group = group ?? {
      threshold: fields.memberThreshold,
      members: new Map(),
      secret: undefined,
      complete: false,
      collected: 0,
    };
    if (created) {
      this.groups.set(fields.groupIndex, targetGroup);
    }
    const copy = new Uint8Array(fields.value);
    targetGroup.members.set(fields.memberIndex, copy);
    targetGroup.collected += 1;
    const rollbackDigest = (): void => {
      targetGroup.members.delete(fields.memberIndex);
      targetGroup.collected -= 1;
      copy.fill(0);
      targetGroup.secret?.fill(0);
      targetGroup.secret = undefined;
      targetGroup.complete = false;
      if (created) {
        this.groups.delete(fields.groupIndex);
      }
    };
    if (targetGroup.members.size >= targetGroup.threshold && !targetGroup.complete) {
      if (!this.completeGroup(targetGroup)) {
        rollbackDigest();
        return { status: "rejected", reason: "digest", progress: this.progress() };
      }
      if (
        this.completeCount() >= params.groupThreshold &&
        !this.completeSet(params.groupThreshold)
      ) {
        rollbackDigest();
        return { status: "rejected", reason: "digest", progress: this.progress() };
      }
    }
    this.params = params;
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
  private completeSet(groupThreshold: number): boolean {
    const complete = [...this.groups.entries()]
      .filter(([, group]) => group.complete)
      .sort(([a], [b]) => a - b)
      .slice(0, groupThreshold);
    const shares = complete.map(([x, group]) => {
      if (group.secret === undefined) {
        throw new KernelError("integrity", "complete group without a recovered secret");
      }
      return { x, y: group.secret };
    });
    const ems = recoverSecret(groupThreshold, shares);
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
