/**
 * Gate 2. Open staking. Seed the pool the same day (scripts/seed-furnace.js).
 *   npx hardhat run scripts/start-staking.js --network robinhood
 * Refuses unless every deployment check passes (drop payout and royalty included) and rarity is
 * frozen. Safe to rerun: a second run changes nothing.
 */
const { ethers } = require("hardhat");
const { loadDeployment, attach, cli } = require("./lib/stack");
const { requireChecks } = require("./lib/checks");

/** @returns {Promise<bigint>} the staking start time (unix seconds) */
async function startStaking(info, signer) {
  const k = await attach(info);
  await requireChecks(info, {}, "Staking was not started.");
  if (!(await k.registry.rarityFrozen())) {
    throw new Error("Rarity is not frozen. Run sync-rarity, verify-rarity and freeze-rarity first. Staking was not started.");
  }
  if ((await k.staking.stakingStartTime()) === 0n) await (await k.staking.connect(signer).startStaking()).wait();
  return k.staking.stakingStartTime();
}

async function main() {
  const [signer] = await ethers.getSigners();
  const at = await startStaking(await loadDeployment(), signer);
  console.log(`Staking is open since ${new Date(Number(at) * 1000).toISOString()}. Seed the pool today: scripts/seed-furnace.js`);
}

if (require.main === module) cli(main);

module.exports = { startStaking };
