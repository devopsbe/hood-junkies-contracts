/**
 * Gate 2. Give a separate keeper key STOKER_ROLE on the Furnace and take it away from the admin key.
 *   KEEPER_ADDRESS=0x... npx hardhat run scripts/set-keeper.js --network robinhood
 * The keeper key must hold no other role: it sits on a server and should only be able to stoke.
 */
const { ethers } = require("hardhat");
const { loadDeployment, attach, cli } = require("./lib/stack");
const { adminRolesHeld } = require("./lib/checks");

async function setKeeper(info, keeper, signer) {
  if (!ethers.isAddress(keeper)) throw new Error(`KEEPER_ADDRESS is not an address: ${keeper}`);
  if (keeper.toLowerCase() === signer.address.toLowerCase()) throw new Error("The keeper must be a different key from the admin key.");
  const held = await adminRolesHeld(info, keeper);
  if (held.length) throw new Error(`${keeper} already holds ${held.join(", ")}. Use a fresh key for the keeper.`);

  const furnace = (await attach(info)).furnace.connect(signer);
  const STOKER = await furnace.STOKER_ROLE();
  if (!(await furnace.hasRole(STOKER, keeper))) await (await furnace.grantRole(STOKER, keeper)).wait();
  if (!(await furnace.hasRole(STOKER, keeper))) throw new Error("The keeper did not receive STOKER_ROLE. The admin key keeps it.");
  if (await furnace.hasRole(STOKER, signer.address)) await (await furnace.revokeRole(STOKER, signer.address)).wait();
}

async function main() {
  const [signer] = await ethers.getSigners();
  await setKeeper(await loadDeployment(), process.env.KEEPER_ADDRESS, signer);
  console.log(`${process.env.KEEPER_ADDRESS} holds STOKER_ROLE. ${signer.address} no longer does.`);
  console.log("Fund the keeper with a little ETH for gas, then start scripts/keeper.js with KEEPER_PRIVATE_KEY.");
}

if (require.main === module) cli(main);

module.exports = { setKeeper };
