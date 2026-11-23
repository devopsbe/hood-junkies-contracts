/**
 * Gate 3, after launch. Move every admin and upgrade role, and ownership of the NFT and OG Pipes
 * collections, from the deployer key to a Safe. The deployer then gives up its own roles.
 *   SAFE_ADDRESS=0x... CONFIRM=HANDOFF npx hardhat run scripts/safe-handoff.js --network robinhood
 * Cannot be undone from the deployer key. Order: grant everything, verify everything, and only
 * then renounce. If a collection uses two-step ownership, the Safe must call acceptOwnership()
 * on it afterwards; `npm run check:mainnet` stays red until the Safe is the owner.
 */
const fs = require("fs");
const { ethers, network } = require("hardhat");
const { loadDeployment, deploymentFile, attach, cli, UPGRADEABLE } = require("./lib/stack");

const SAFE_ABI = [
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function nonce() view returns (uint256)",
];
const OWNABLE_ABI = ["function owner() view returns (address)", "function transferOwnership(address newOwner)"];
const ROLES = ["UPGRADER_ROLE", "ADMIN_ROLE", "DEFAULT_ADMIN_ROLE"]; // renounced in this order, DEFAULT_ADMIN last
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** @returns {Promise<object>} the deployment record with `admin` set to the Safe */
async function safeHandoff(info, safeAddress, signer, log = console.log) {
  if (!ethers.isAddress(safeAddress) || same(safeAddress, signer.address)) throw new Error(`SAFE_ADDRESS is not usable: ${safeAddress}`);
  const safe = await ethers.getContractAt(SAFE_ABI, safeAddress);
  let threshold, owners, nonce;
  try {
    [threshold, owners, nonce] = await Promise.all([safe.getThreshold(), safe.getOwners(), safe.nonce()]);
  } catch {
    throw new Error(`${safeAddress} does not answer as a Safe on this chain. Nothing was changed.`);
  }
  // Same proof as for the treasury: these rights cannot come back if the Safe cannot act.
  if (nonce === 0n) throw new Error("This Safe has never executed a transaction. Send one from it to prove the owners can sign, then rerun.");
  log(`Safe ${safeAddress}: ${threshold} of ${owners.length} owners.`);
  if (threshold < 2n) log("WARNING: one key alone controls this Safe.");

  const k = await attach(info);
  if ((await k.staking.stakingStartTime()) === 0n || (await k.furnace.lpTokenId()) === 0n || !(await k.registry.rarityFrozen())) {
    throw new Error("Launch is not finished (rarity frozen, staking started, pool seeded). After the handoff each of those needs the Safe. Nothing was changed.");
  }
  if (await k.furnace.hasRole(await k.furnace.STOKER_ROLE(), signer.address)) {
    throw new Error("The deployer still holds STOKER_ROLE. Run scripts/set-keeper.js first, or nobody but the Safe could appoint a keeper. Nothing was changed.");
  }

  const contracts = [];
  for (const name of UPGRADEABLE) contracts.push([name, await ethers.getContractAt(name, info.contracts[name], signer)]);

  for (const [name, c] of contracts) {
    for (const role of ROLES) {
      if (!(await c.hasRole(await c[role](), safeAddress))) await (await c.grantRole(await c[role](), safeAddress)).wait();
    }
    log(`${name}: Safe granted ${ROLES.join(", ")}`);
  }
  for (const [name, c] of contracts) {
    for (const role of ROLES) {
      if (!(await c.hasRole(await c[role](), safeAddress))) throw new Error(`${name}: the Safe does not hold ${role}. Nothing was renounced.`);
    }
  }

  const collections = { NFT: info.contracts.NFT, "OG Pipes": info.external.ogPipes };
  for (const [label, address] of Object.entries(collections)) {
    if (!address) continue;
    const c = await ethers.getContractAt(OWNABLE_ABI, address, signer);
    if (same(await c.owner(), signer.address)) await (await c.transferOwnership(safeAddress)).wait();
    const done = same(await c.owner(), safeAddress);
    log(`${label} ${address}: ${done ? "owned by the Safe" : "transfer started. The Safe must call acceptOwnership()"}`);
  }

  for (const [name, c] of contracts) {
    for (const role of ROLES) {
      if (await c.hasRole(await c[role](), signer.address)) await (await c.renounceRole(await c[role](), signer.address)).wait();
    }
    log(`${name}: deployer renounced its roles`);
  }
  return { ...info, admin: safeAddress };
}

async function main() {
  if (process.env.CONFIRM !== "HANDOFF") throw new Error("This cannot be undone from the deployer key. Rerun with CONFIRM=HANDOFF.");
  const [signer] = await ethers.getSigners();
  const info = await safeHandoff(await loadDeployment(), process.env.SAFE_ADDRESS || "", signer);
  // A fork reports chain 4663 too. Writing here would make the next real deploy refuse to run.
  if (network.name === "hardhat" || network.name === "localhost") {
    console.log("\nLocal network: roles moved, deployment file left untouched.");
  } else {
    const file = deploymentFile(Number(info.chainId));
    fs.writeFileSync(file, JSON.stringify(info, null, 2) + "\n");
    console.log(`\nWrote ${file} with admin = the Safe. Commit it.`);
  }
  console.log("From the Safe: call acceptOwnership() on the NFT and OG Pipes contracts, then run npm run check:mainnet.");
}

if (require.main === module) cli(main);

module.exports = { safeHandoff };
