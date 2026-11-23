/**
 * Gate 1. Point the drop at the new stack: SeaDrop creator payout → SaleSplitter, royalty → Furnace.
 *   ROYALTY_BPS=500 npx hardhat run scripts/set-seadrop-payout.js --network robinhood
 * ROYALTY_BPS has no default (500 = 5%). Run with the key that owns the NFT contract. Safe to rerun.
 */
const { ethers } = require("hardhat");
const { loadDeployment, cli } = require("./lib/stack");
const { requireChecks } = require("./lib/checks");

const NFT_ABI = [
  "function owner() view returns (address)",
  "function royaltyBasisPoints() view returns (uint256)",
  "function updateCreatorPayoutAddress(address seaDropImpl, address payoutAddress)",
  "function setRoyaltyInfo((address royaltyAddress, uint96 royaltyBps) newInfo)",
];
const MAX_ROYALTY_BPS = 1000; // 10%. A guard against a typo such as 5000.

/** Refuses to touch the drop unless the stack passes its own checks first, and re-checks after. */
async function setDropPayout(info, royaltyBps, signer) {
  if (!Number.isInteger(royaltyBps) || royaltyBps < 0 || royaltyBps > MAX_ROYALTY_BPS) {
    throw new Error(`ROYALTY_BPS must be a whole number from 0 to ${MAX_ROYALTY_BPS} (500 = 5%). Got: ${royaltyBps}`);
  }
  const nft = await ethers.getContractAt(NFT_ABI, info.contracts.NFT, signer);
  const owner = await nft.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`${signer.address} does not own the NFT contract (owner is ${owner})`);
  }
  await requireChecks(info, { seaDrop: false }, "The drop was not touched.");

  await (await nft.updateCreatorPayoutAddress(info.external.seaDrop, info.contracts.SaleSplitter)).wait();
  await (await nft.setRoyaltyInfo({ royaltyAddress: info.contracts.Furnace, royaltyBps })).wait();

  await requireChecks(info, {}, "The drop payout or royalty did not take. Fix before the mint opens.");
  const bps = await nft.royaltyBasisPoints();
  if (bps !== BigInt(royaltyBps)) throw new Error(`Royalty is ${bps} bps on chain, expected ${royaltyBps}`);
}

async function main() {
  if (!/^\d+$/.test(process.env.ROYALTY_BPS || "")) throw new Error("ROYALTY_BPS is required, a whole number of basis points (500 = 5%). There is no default.");
  const [signer] = await ethers.getSigners();
  const info = await loadDeployment();
  await setDropPayout(info, Number(process.env.ROYALTY_BPS), signer);
  console.log(`Drop payout → SaleSplitter ${info.contracts.SaleSplitter}`);
  console.log(`Royalty ${process.env.ROYALTY_BPS} bps → Furnace ${info.contracts.Furnace}`);
  console.log("All deployment checks pass, including the drop payout and royalty.");
}

if (require.main === module) cli(main);

module.exports = { setDropPayout };
