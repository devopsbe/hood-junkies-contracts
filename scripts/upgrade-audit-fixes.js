/**
 * Staking audit fixes: locked JROK cannot move into a Junkie that unlocks sooner, and a pause
 * no longer blocks an unstake request or the settle of a paid overdrive roll.
 * Staking only, chain 4663. Does not move anyone's JROK and does not change any streak or lock.
 *
 * Fork first: FORK=1 npx hardhat test test/fork/AuditFixes.fork.test.js
 * Mainnet:    npx hardhat run scripts/upgrade-audit-fixes.js --network robinhood
 */
const fs = require("fs");
const { ethers, upgrades, network } = require("hardhat");
const { loadDeployment, deploymentFile } = require("./lib/stack");
const { readTrap, assertSame } = require("./upgrade-nft-and-jrok-move");

async function streaksOf(staking, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    out.push(...(await Promise.all(batch.map(async (row) => `${await staking.clockStreak(row.id)}/${await staking.bonusShifts(row.id)}`))));
  }
  return out;
}

/**
 * @param {{ persist: boolean, ids?: bigint[] }} opts `ids` limits the before/after read to a sample (fork rehearsal).
 * @returns {Promise<string>} the new Staking implementation address
 */
async function runAuditUpgrade(signer, { persist, ids }) {
  const info = await loadDeployment();
  const staking = await ethers.getContractAt("Staking", info.contracts.Staking, signer);
  const jrok = await ethers.getContractAt("JROKToken", info.contracts.JROKToken, signer);
  const emissions = await ethers.getContractAt("EmissionsManager", info.contracts.EmissionsManager, signer);
  if (!(await staking.hasRole(await staking.UPGRADER_ROLE(), signer.address))) {
    throw new Error("Signer lacks Staking UPGRADER_ROLE.");
  }

  const before = await readTrap(staking, emissions, jrok, ids);
  const total = await staking.totalStaked();
  if (!ids && BigInt(before.length) !== total) throw new Error(`Read ${before.length} trapped Junkies, Staking reports ${total}.`);
  const streaks = await streaksOf(staking, before);
  console.log(`trapped ${before.length}`);

  const factory = await ethers.getContractFactory("Staking", signer);
  await upgrades.validateUpgrade(info.contracts.Staking, factory, { kind: "uups" });
  const implBefore = await upgrades.erc1967.getImplementationAddress(info.contracts.Staking);
  await (await upgrades.upgradeProxy(info.contracts.Staking, factory)).waitForDeployment();
  const impl = await upgrades.erc1967.getImplementationAddress(info.contracts.Staking);
  if (impl.toLowerCase() === implBefore.toLowerCase()) throw new Error("Staking implementation did not change.");
  console.log("Staking", impl);

  assertSame(before, await readTrap(staking, emissions, jrok, ids), ["balance", "snapshot", "unlock"]);
  if ((await streaksOf(staking, before)).join() !== streaks.join()) throw new Error("A streak changed.");
  console.log("Trap, locks and streaks unchanged. No JROK moved.");

  if (persist) {
    info.implementations.Staking = impl;
    fs.writeFileSync(deploymentFile(info.chainId), JSON.stringify(info, null, 2) + "\n");
  }
  return impl;
}

async function main() {
  if (network.name !== "robinhood") throw new Error("Refusing. Use --network robinhood.");
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 4663n) throw new Error(`Refusing chain ${net.chainId}.`);
  const [signer] = await ethers.getSigners();
  const info = await loadDeployment();
  if (signer.address.toLowerCase() !== info.admin.toLowerCase()) throw new Error(`Signer ${signer.address} is not the admin.`);

  const tx = await (await ethers.getContractFactory("Staking", signer)).getDeployTransaction();
  const price = (await ethers.provider.getFeeData()).gasPrice ?? 1n;
  const need = (400_000n + (await ethers.provider.estimateGas({ ...tx, from: signer.address }))) * price;
  const balance = await ethers.provider.getBalance(signer.address);
  if (balance < need) throw new Error(`Admin needs ${ethers.formatEther(need - balance)} more ETH for gas.`);

  await runAuditUpgrade(signer, { persist: true });
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}

module.exports = { runAuditUpgrade };
