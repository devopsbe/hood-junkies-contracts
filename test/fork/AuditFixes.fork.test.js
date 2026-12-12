const { expect } = require("chai");
const { ethers } = require("hardhat");
const helpers = require("@nomicfoundation/hardhat-network-helpers");
const { loadDeployment } = require("../../scripts/lib/stack");
const { runAuditUpgrade } = require("../../scripts/upgrade-audit-fixes");

const ADMIN = "0xA0545E30eaD4362078466A1AFfA41049aE123109";
const SAMPLE = 30;

async function asUser(address) {
  await helpers.impersonateAccount(address);
  await helpers.setBalance(address, ethers.parseEther("1"));
  return ethers.getSigner(address);
}

/**
 * Live trapped Junkies, read straight from mainnet. The public RPC prunes old state within
 * minutes, so the fork itself only reads a sample.
 */
async function liveTrap(info) {
  const url = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
  const rpc = new ethers.JsonRpcProvider(url, 4663, { batchMaxCount: 1, staticNetwork: true });
  const staking = new ethers.Contract(info.contracts.Staking, [
    "function tokenStaker(uint256) view returns (address)",
    "function jrokUnlockAt(uint256) view returns (uint256)",
    "function tokenBoundAccounts(uint256) view returns (address)",
  ], rpc);
  const jrok = new ethers.Contract(info.contracts.JROKToken, ["function balanceOf(address) view returns (uint256)"], rpc);
  const rows = [];
  for (let start = 1; start <= 2222; start += 25) {
    const ids = Array.from({ length: Math.min(25, 2223 - start) }, (_, i) => BigInt(start + i));
    const batch = await Promise.all(ids.map(async (id) => {
      const user = await staking.tokenStaker(id);
      if (user === ethers.ZeroAddress) return null;
      const [unlock, wallet] = await Promise.all([staking.jrokUnlockAt(id), staking.tokenBoundAccounts(id)]);
      return { id, user, unlock, balance: await jrok.balanceOf(wallet) };
    }));
    rows.push(...batch.filter(Boolean));
  }
  return rows;
}

(process.env.FORK ? describe : describe.skip)("Fork: Staking audit fixes", function () {
  this.timeout(900_000);

  it("upgrades without changing a trapped Junkie, then applies the new rules", async function () {
    const info = await loadDeployment();
    const rows = await liveTrap(info);

    const byUser = new Map();
    for (const row of rows) byUser.set(row.user, [...(byUser.get(row.user) || []), row]);
    const pair = [...byUser.values()]
      .map((list) => [...list].sort((a, b) => (a.unlock < b.unlock ? -1 : 1)))
      .map((list) => [list[0], list[list.length - 1]])
      .find(([older, newer]) => older.unlock < newer.unlock && newer.balance > 0n);
    const sample = [...new Set([...rows.slice(0, SAMPLE), ...(pair || [])].map((r) => r.id))];

    await ethers.provider.send("hardhat_mine", []);
    const admin = await asUser(ADMIN);
    await runAuditUpgrade(admin, { persist: false, ids: sample });
    const staking = await ethers.getContractAt("Staking", info.contracts.Staking, admin);

    expect(pair, "no holder has two Junkies with different unlock dates").to.not.equal(undefined);
    const [older, newer] = pair;
    const holder = await asUser(older.user);
    await expect(staking.connect(holder).transferJrokToJunkie(newer.id, older.id, 1n)).to.be.revertedWithCustomError(
      staking,
      "JrokStillLocked"
    );

    await staking.pause();
    let exit;
    for (const row of rows.slice(0, SAMPLE)) {
      if ((await staking.stakes(row.user, row.id)).unstakeRequestedAt === 0n) { exit = row; break; }
    }
    const exiter = await asUser(exit.user);
    await expect(staking.connect(exiter).claimRewards(exit.id)).to.be.revertedWithCustomError(staking, "EnforcedPause");
    await staking.connect(exiter).requestUnstake(exit.id);
    expect((await staking.stakes(exit.user, exit.id)).unstakeRequestedAt).to.be.gt(0n);
  });
});
