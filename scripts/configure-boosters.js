/**
 * Gate 2. Point Staking at partner collections. OG Pipes are set by the deploy, not here.
 *   npx hardhat run scripts/configure-boosters.js --network robinhood
 * With no boosters.json this prints that and exits. A file looks like:
 *   { "nft": [{ "index": 0, "collection": "0x...", "active": true }],
 *     "erc20": [{ "index": 0, "token": "0x...", "threshold": "1000", "active": true }] }
 * threshold is a whole token amount (18 decimals). Safe to rerun.
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const { loadDeployment, attach, cli } = require("./lib/stack");

const FILE = path.join(__dirname, "..", "boosters.json");

async function configureBoosters(info, file, signer, log = console.log) {
  if (!fs.existsSync(file)) {
    log(`No ${path.basename(file)}. OG Pipes were set at deploy; there is nothing else to configure.`);
    return;
  }
  const { nft = [], erc20 = [] } = JSON.parse(fs.readFileSync(file, "utf8"));
  const staking = (await attach(info)).staking.connect(signer);
  for (const row of nft) {
    await (await staking.setNftBooster(row.index, row.collection, row.active)).wait();
    log(`NFT booster ${row.index}: ${row.collection} active=${row.active}`);
  }
  for (const row of erc20) {
    await (await staking.setErc20Booster(row.index, row.token, ethers.parseEther(String(row.threshold)), row.active)).wait();
    log(`ERC20 booster ${row.index}: ${row.token} from ${row.threshold}`);
  }
}

async function main() {
  const [signer] = await ethers.getSigners();
  await configureBoosters(await loadDeployment(), FILE, signer);
}

if (require.main === module) cli(main);

module.exports = { configureBoosters };
