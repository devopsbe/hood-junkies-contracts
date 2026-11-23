/**
 * Gate 1. Pause the JROK token of the abandoned Nov 8 stack so nobody can trade the wrong token.
 *   npx hardhat run scripts/pause-old-jrok.js --network robinhood
 * Its whole 10M supply sits in the old Furnace and no pool was ever seeded. Safe to rerun.
 */
const fs = require("fs");
const { ethers } = require("hardhat");
const { deploymentFile, cli } = require("./lib/stack");
const abandoned = require("../deployments/4663-abandoned-2026-11-08.json");

/** @returns {Promise<string>} the paused token's address */
async function pauseOldJrok(signer, liveInfo) {
  const { chainId } = await ethers.provider.getNetwork();
  if (String(chainId) !== String(abandoned.chainId)) throw new Error(`The abandoned stack is on chain ${abandoned.chainId}, not ${chainId}`);
  const address = abandoned.contracts.JROKToken;
  if (liveInfo && liveInfo.contracts.JROKToken.toLowerCase() === address.toLowerCase()) {
    throw new Error("The abandoned record and the live deployment name the same JROK token. Refusing to pause it.");
  }
  const jrok = await ethers.getContractAt("JROKToken", address, signer);
  if (!(await jrok.paused())) await (await jrok.pause()).wait();
  if (!(await jrok.paused())) throw new Error(`Old JROK ${address} is still not paused`);
  return address;
}

async function main() {
  const [signer] = await ethers.getSigners();
  const file = deploymentFile(Number((await ethers.provider.getNetwork()).chainId));
  const live = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  console.log(`Old JROK ${await pauseOldJrok(signer, live)} is paused.`);
}

if (require.main === module) cli(main);

module.exports = { pauseOldJrok };
