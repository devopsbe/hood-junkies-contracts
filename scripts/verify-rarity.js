/**
 * Assert the on-chain JunkieRegistry rarities match rarity-data.json for the whole collection.
 *   npx hardhat run scripts/verify-rarity.js --network robinhood        (npm run verify:rarity)
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const { loadDeployment, cli } = require("./lib/stack");

const DATA_PATH = path.join(__dirname, "..", "rarity-data.json");
const NAMES = ["Common", "Uncommon", "Rare", "Mythic"];

function loadAssignments() {
  if (!fs.existsSync(DATA_PATH)) throw new Error("rarity-data.json missing. Run sync-rarity.js first.");
  return JSON.parse(fs.readFileSync(DATA_PATH, "utf8")).assignments || [];
}

/**
 * Compare every token id from 1 to collectionSize against `assignments` ([{tokenId, rarity}]).
 * @returns {Promise<{size: number, bad: number[], counts: object}>} `bad` lists ids that are unset
 *          on chain, absent from the data, or different. A failed read counts as bad.
 */
async function rarityMismatches(info, assignments) {
  const registry = await ethers.getContractAt("JunkieRegistry", info.contracts.JunkieRegistry);
  const size = Number(await registry.collectionSize());
  const want = new Map(assignments.map((a) => [Number(a.tokenId), Number(a.rarity)]));
  const bad = [];
  const counts = {};
  for (let start = 1; start <= size; start += 50) {
    const ids = Array.from({ length: Math.min(50, size - start + 1) }, (_, i) => start + i);
    // getRarity reverts for a token with no rarity assigned.
    const got = await Promise.all(ids.map((id) => registry.getRarity(id).then(Number, () => null)));
    ids.forEach((id, i) => {
      if (got[i] === null || got[i] !== want.get(id)) bad.push(id);
      else counts[NAMES[got[i]]] = (counts[NAMES[got[i]]] || 0) + 1;
    });
  }
  return { size, bad, counts };
}

async function main() {
  const { size, bad, counts } = await rarityMismatches(await loadDeployment(), loadAssignments());
  console.log("Matching on chain:", JSON.stringify(counts));
  if (bad.length) {
    throw new Error(`FAILED: ${bad.length} of ${size} tokens are unset or differ from rarity-data.json (first: ${bad.slice(0, 10).join(", ")})`);
  }
  console.log(`OK: all ${size} rarities match rarity-data.json`);
}

if (require.main === module) cli(main);

module.exports = { rarityMismatches, loadAssignments };
