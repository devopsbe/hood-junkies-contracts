/**
 * Partner NFT boosts multiply after the pipe. JROK can move between a holder's trapped Junkies.
 * Chain 4663 only. Does not move anyone's JROK.
 *
 * Fork first: FORK=1 npx hardhat test test/fork/NftBoostAndMove.fork.test.js
 * Mainnet:    npx hardhat run scripts/upgrade-nft-and-jrok-move.js --network robinhood
 */
const fs = require("fs");
const { ethers, upgrades, network } = require("hardhat");
const { loadDeployment, deploymentFile } = require("./lib/stack");

const STEP = 50_000;
const LOOKBACK = 3_000_000;

async function trappedIds(staking) {
  const latest = await ethers.provider.getBlockNumber();
  const from = Math.max(0, latest - LOOKBACK);
  const topic = staking.interface.getEvent("Staked").topicHash;
  const address = await staking.getAddress();
  const ids = new Set();
  for (let start = from; start <= latest; start += STEP) {
    const logs = await ethers.provider.getLogs({
      address,
      topics: [topic],
      fromBlock: start,
      toBlock: Math.min(start + STEP - 1, latest),
    });
    for (const log of logs) ids.add(staking.interface.parseLog(log).args.tokenId);
  }
  const trapped = [];
  for (const id of ids) {
    const user = await staking.tokenStaker(id);
    if (user === ethers.ZeroAddress) continue;
    if ((await staking.stakes(user, id)).isStaked) trapped.push(id);
  }
  if (trapped.length === 0) throw new Error("No trapped Junkies in the lookback window.");
  return trapped;
}

async function readTrap(staking, emissions, jrok) {
  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const rows = [];
  for (const id of await trappedIds(staking)) {
    const user = await staking.tokenStaker(id);
    const info = await staking.stakes(user, id);
    const cum = await staking.cumulativeStakeDuration(user, id);
    const wallet = await staking.tokenBoundAccounts(id);
    rows.push({
      id,
      user,
      wallet,
      rate: await emissions.boostedDailyRate(id, cum + (now - info.stakedAt)),
      balance: await jrok.balanceOf(wallet),
      snapshot: await staking.jrokBalanceSnapshot(id),
      unlock: await staking.jrokUnlockAt(id),
    });
  }
  return rows;
}

function assertSame(before, after, fields) {
  const byId = new Map(after.map((row) => [row.id.toString(), row]));
  if (before.length !== after.length) {
    throw new Error(`Trapped set changed ${before.length} -> ${after.length}`);
  }
  for (const row of before) {
    const next = byId.get(row.id.toString());
    if (!next) throw new Error(`#${row.id} left the trap during the upgrade`);
    for (const field of fields) {
      if (row[field] !== next[field]) {
        throw new Error(`#${row.id} ${field} changed ${row[field]} -> ${next[field]}`);
      }
    }
  }
}

async function upgradeProxy(name, proxy, signer) {
  const factory = await ethers.getContractFactory(name, signer);
  const upgraded = await upgrades.upgradeProxy(proxy, factory);
  await upgraded.waitForDeployment();
  return upgrades.erc1967.getImplementationAddress(proxy);
}

async function assertOutsideMoveReverts(jrok, staking, fromWallet, holder) {
  const data = jrok.interface.encodeFunctionData("moveBetween", [fromWallet, holder, 1n]);
  const selector = ethers.id("MoveNotAllowed()").slice(0, 10);
  let reverted = false;
  try {
    await ethers.provider.call({ to: await jrok.getAddress(), from: await staking.getAddress(), data });
  } catch (error) {
    const blob = `${error.data || ""} ${error.message || ""}`.toLowerCase();
    if (!blob.includes(selector.slice(2)) && !blob.includes("movenotallowed")) throw error;
    reverted = true;
  }
  if (!reverted) throw new Error("moveBetween to a holder did not revert.");
}

async function runUpgrade(signer, { persist }) {
  const info = await loadDeployment();
  const staking = await ethers.getContractAt("Staking", info.contracts.Staking, signer);
  const emissions = await ethers.getContractAt("EmissionsManager", info.contracts.EmissionsManager, signer);
  const jrok = await ethers.getContractAt("JROKToken", info.contracts.JROKToken, signer);
  for (const [contract, label] of [
    [emissions, "EmissionsManager"],
    [jrok, "JROK"],
    [staking, "Staking"],
  ]) {
    if (!(await contract.hasRole(await contract.UPGRADER_ROLE(), signer.address))) {
      throw new Error(`Signer lacks ${label} UPGRADER_ROLE.`);
    }
  }

  const before = await readTrap(staking, emissions, jrok);
  console.log(`trapped ${before.length}`);
  const supply = await jrok.totalSupply();

  const emissionsImpl = await upgradeProxy("EmissionsManager", info.contracts.EmissionsManager, signer);
  assertSame(before, await readTrap(staking, emissions, jrok), ["rate", "balance", "snapshot", "unlock"]);
  console.log("EmissionsManager", emissionsImpl, "rates unchanged");

  const jrokImpl = await upgradeProxy("JROKToken", info.contracts.JROKToken, signer);
  if ((await jrok.totalSupply()) !== supply) throw new Error("JROK supply changed.");
  await (await jrok.setMover(info.contracts.Staking)).wait();
  if ((await jrok.mover()).toLowerCase() !== info.contracts.Staking.toLowerCase()) {
    throw new Error("mover was not set to Staking.");
  }
  await assertOutsideMoveReverts(jrok, staking, before[0].wallet, signer.address);
  assertSame(before, await readTrap(staking, emissions, jrok), ["balance", "snapshot", "unlock"]);
  console.log("JROK", jrokImpl, "supply unchanged, outside move reverts");

  const stakingImpl = await upgradeProxy("Staking", info.contracts.Staking, signer);
  const sample = before[0];
  const user = await staking.tokenStaker(sample.id);
  if (!(await staking.stakes(user, sample.id)).isStaked) throw new Error(`#${sample.id} is no longer staked.`);
  if ((await staking.jrokBalanceSnapshot(sample.id)) !== sample.snapshot) {
    throw new Error(`#${sample.id} snapshot changed.`);
  }
  if ((await staking.jrokUnlockAt(sample.id)) !== sample.unlock) {
    throw new Error(`#${sample.id} unlock changed.`);
  }
  assertSame(before, await readTrap(staking, emissions, jrok), ["rate", "balance", "snapshot", "unlock"]);
  console.log("Staking", stakingImpl, "trap unchanged. No JROK was moved.");

  if (persist) {
    info.implementations.EmissionsManager = emissionsImpl;
    info.implementations.JROKToken = jrokImpl;
    info.implementations.Staking = stakingImpl;
    fs.writeFileSync(deploymentFile(info.chainId), JSON.stringify(info, null, 2) + "\n");
  }
}

async function main() {
  if (network.name !== "robinhood") throw new Error("Refusing. Use --network robinhood.");
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 4663n) throw new Error(`Refusing chain ${net.chainId}.`);
  const [signer] = await ethers.getSigners();
  const info = await loadDeployment();
  if (signer.address.toLowerCase() !== info.admin.toLowerCase()) {
    throw new Error(`Signer ${signer.address} is not the admin.`);
  }
  await runUpgrade(signer, { persist: true });
}

if (process.argv.join(" ").includes("upgrade-nft-and-jrok-move")) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}

module.exports = { readTrap, assertSame, runUpgrade };
