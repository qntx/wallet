#!/usr/bin/env python3
"""Independent oracle for the display yields (vectors/yields/*.json).

Solana: the delegator APY of every current validator, derived from chain data alone. Inputs are
the raw JSON-RPC answers of `getInflationRate`, `getEpochInfo`, `getSupply`
(`excludeNonCirculatingAccountsList: true`) and `getVoteAccounts`, recorded with curl from
https://api.mainnet-beta.solana.com. `getVoteAccounts` rows keep only the fields the derivation
reads (votePubkey, nodePubkey, activatedStake, commission, inflationRewardsCommissionBps).

  epochYears   = slotsInEpoch / SLOTS_PER_YEAR           (Agave's nominal 2.5 slots/s year)
  epochRate    = inflation.validator * supply.total * epochYears / totalStake
  r            = epochRate * (1 - commissionBps / 10000)
  apy          = (1 + r) ** (1 / epochYears) - 1          (percent, two decimals)

totalStake sums activatedStake over current and delinquent vote accounts. commissionBps is
inflationRewardsCommissionBps when it is an integer in 0..10000, else commission * 100. Every
number is a binary float, as the engine parses it from JSON.

Lido: the raw `GET https://eth-api.lido.fi/v1/protocol/steth/apr/sma` answer and the display
value it yields — smaApr to two decimals, `at` the newest aprs[].timeUnix in Unix ms.

Usage: python3 scripts/vectors/yields-oracle.py <dir with getInflationRate.json getEpochInfo.json
  getSupply.json getVoteAccounts.json lido-sma.json> <recordedAt ISO date>
"""
import json
import sys

SLOTS_PER_YEAR = 365.242199 * 24.0 * 60.0 * 60.0 * 2.5
KEEP = ("votePubkey", "nodePubkey", "activatedStake", "commission", "inflationRewardsCommissionBps")


def load(directory, name):
    with open(f"{directory}/{name}.json") as handle:
        return json.load(handle)


def commission_bps(row):
    bps = row.get("inflationRewardsCommissionBps")
    if isinstance(bps, int) and not isinstance(bps, bool) and 0 <= bps <= 10000:
        return bps
    return row["commission"] * 100


def main():
    directory, recorded_at = sys.argv[1], sys.argv[2]
    inflation = load(directory, "getInflationRate")["result"]
    epoch = load(directory, "getEpochInfo")["result"]
    supply = load(directory, "getSupply")["result"]
    votes = load(directory, "getVoteAccounts")["result"]
    votes = {key: [{k: row[k] for k in KEEP if k in row} for row in votes[key]] for key in ("current", "delinquent")}
    assert inflation["epoch"] == epoch["epoch"]

    total_stake = sum(float(row["activatedStake"]) for row in votes["current"] + votes["delinquent"])
    epoch_years = float(epoch["slotsInEpoch"]) / SLOTS_PER_YEAR
    epoch_rate = float(inflation["validator"]) * float(supply["value"]["total"]) * epoch_years / total_stake
    expected = []
    near = []
    for row in votes["current"]:
        bps = commission_bps(row)
        r = epoch_rate * (1.0 - bps / 10000.0)
        apy = ((1.0 + r) ** (1.0 / epoch_years) - 1.0) * 100.0
        scaled = apy * 100.0
        if abs(scaled - round(scaled) - 0.5) < 1e-6 or abs(scaled - round(scaled) + 0.5) < 1e-6:
            near.append(row["votePubkey"])
        expected.append({"vote": row["votePubkey"], "commissionBps": bps, "apy": f"{apy:.2f}"})
    if near:
        raise SystemExit(f"rounding-boundary cases, re-record: {near}")

    lido = load(directory, "lido-sma")
    aprs = lido["data"]["aprs"]
    json.dump(
        {
            "solana": {
                "source": "https://api.mainnet-beta.solana.com",
                "recordedAt": recorded_at,
                "rpc": {
                    "getInflationRate": inflation,
                    "getEpochInfo": epoch,
                    "getSupply": supply,
                    "getVoteAccounts": votes,
                },
                "expected": {"slotsPerYear": SLOTS_PER_YEAR, "totalStake": total_stake, "validators": expected},
            },
            "lido": {
                "source": "https://eth-api.lido.fi/v1/protocol/steth/apr/sma",
                "recordedAt": recorded_at,
                "response": lido,
                "expected": {"apr": f"{lido['data']['smaApr']:.2f}", "at": aprs[-1]["timeUnix"] * 1000},
            },
        },
        sys.stdout,
        indent=1,
    )
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
