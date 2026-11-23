/**
 * Gate 2. Freeze rarity for good. One-way: no rarity can be set or changed afterwards.
 *   CONFIRM=FREEZE npx hardhat run scripts/freeze-rarity.js --network robinhood
 * Refuses unless every token from 1 to collectionSize has a rarity on chain and it matches
 * rarity-data.json. A token frozen without a rarity could never be staked.
 */
const { ethers } = require("hardhat");
const { loadDeployment, cli } = require("./lib/stack");
const { rarityMismatches, loadAssignments } = require("./verify-rarity");

/** @returns {Promise<object>} how many tokens hold each rarity */
async function freezeRarity(info, assignments, signer) {
  const registry = await ethers.getContractAt("JunkieRegistry", info.contracts.JunkieRegistry, signer);
  const { size, bad, counts } = await rarityMismatches(info, assignments);
  if (bad.length) {
    throw new Error(
      `${bad.length} of ${size} tokens are unset or differ from the rarity data (first: ${bad.slice(0, 10).join(", ")}). Nothing was frozen.`
    );
  }
  if (!(await registry.rarityFrozen())) await (await registry.freezeRarity()).wait();
  if (!(await registry.rarityFrozen())) throw new Error("freezeRarity() was sent but the registry is not frozen");
  return counts;
}

async function main() {
  if (process.env.CONFIRM !== "FREEZE") throw new Error("This cannot be undone. Rerun with CONFIRM=FREEZE.");
  const [signer] = await ethers.getSigners();
  const counts = await freezeRarity(await loadDeployment(), loadAssignments(), signer);
  console.log("Rarity frozen:", JSON.stringify(counts));
}

if (require.main === module) cli(main);

module.exports = { freezeRarity };
