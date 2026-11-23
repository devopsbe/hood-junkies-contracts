/**
 * One deploy routine for the whole Hood Junkies stack. scripts/deploy.js and the mainnet-fork
 * rehearsal both call it, so the rehearsal exercises the code that runs on mainnet.
 */
const { ethers, upgrades, network } = require("hardhat");
const fs = require("fs");
const path = require("path");

const PAYEES = {
  glyph: "0xc7b88e0d49970607275aa138ce85f5d60b6fa52a",
  uncleB: "0xa7ce207e577b7b1ca3ab18f82beeaa63e0335d6f",
  ogbe: "0x5355107f02c6c1ffeab373699ba12b8463062e1c",
  treasury: "0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402",
};
const SEADROP = "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5";
const LP_PREMINT = ethers.parseEther("10000000");
const FEE_TIER = 3000;
const [TICK_LOWER, TICK_UPPER] = [-887220, 887220]; // full range at 0.3%
const UPGRADEABLE = ["JROKToken", "EmissionsManager", "JunkieRegistry", "Staking", "Furnace"];

const deploymentFile = (chainId) => path.join(__dirname, "..", "..", "deployments", `${chainId}.json`);

/** The tracked record of the live deployment on the connected chain. */
async function loadDeployment() {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const file = deploymentFile(chainId);
  if (!fs.existsSync(file)) throw new Error(`${file} not found. Deploy first.`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Contract handles for a deployment record. */
async function attach(info) {
  const c = info.contracts;
  const at = (name, addr) => ethers.getContractAt(name, addr);
  return {
    jrok: await at("JROKToken", c.JROKToken),
    emissions: await at("EmissionsManager", c.EmissionsManager),
    registry: await at("JunkieRegistry", c.JunkieRegistry),
    reg6551: await at("ERC6551Registry", c.ERC6551Registry),
    walletImpl: await at("JunkieWallet", c.JunkieWalletImpl),
    staking: await at("Staking", c.Staking),
    furnace: await at("Furnace", c.Furnace),
    splitter: await at("SaleSplitter", c.SaleSplitter),
  };
}

/**
 * Deploy and wire everything. Does not start staking and does not seed the pool.
 * @param {{nft: string, weth: string, swapRouter?: string, positionManager?: string, ogPipes?: string, log?: Function}} o
 *        swapRouter and positionManager are omitted on test networks without Uniswap.
 * @returns {Promise<object>} the deployment record (addresses, implementations, block range)
 */
async function deployStack({ nft, weth, swapRouter, positionManager, ogPipes, log = console.log }) {
  const [deployer] = await ethers.getSigners();
  const admin = deployer.address;
  const startBlock = await ethers.provider.getBlockNumber();
  const send = async (tx) => (await tx).wait();
  const addr = (c) => c.getAddress();
  const proxy = async (name, args) => {
    const c = await upgrades.deployProxy(await ethers.getContractFactory(name), args, { kind: "uups" });
    await c.waitForDeployment();
    log(`${name}: ${await addr(c)}`);
    return c;
  };
  const plain = async (name, ...args) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    log(`${name}: ${await addr(c)}`);
    return c;
  };

  const jrok = await proxy("JROKToken", [admin]);
  const emissions = await proxy("EmissionsManager", [admin]);
  const registry = await proxy("JunkieRegistry", [admin, nft]);
  const reg6551 = await plain("ERC6551Registry");
  const walletImpl = await plain("JunkieWallet");
  const staking = await proxy("Staking", [
    nft, await addr(jrok), await addr(emissions), await addr(reg6551), await addr(walletImpl), admin,
  ]);
  const furnace = await proxy("Furnace", [await addr(jrok), weth, admin]);
  const splitter = await plain(
    "SaleSplitter", PAYEES.glyph, PAYEES.uncleB, PAYEES.ogbe, PAYEES.treasury, await addr(furnace)
  );

  log("Wiring...");
  await send(reg6551.setStakingManager(await addr(staking)));
  await send(emissions.setStaking(await addr(staking)));
  await send(emissions.setRegistry(await addr(registry)));
  await send(emissions.setJrokToken(await addr(jrok)));
  await send(emissions.grantRole(await emissions.GOVERNOR_ROLE(), await addr(furnace)));
  await send(registry.setStakingContract(await addr(staking)));
  await send(registry.setJrokToken(await addr(jrok)));
  await send(registry.setFurnace(await addr(furnace)));
  await send(staking.setFurnace(await addr(furnace)));
  if (ogPipes) await send(staking.setOgPipes(ogPipes));
  if (swapRouter) await send(furnace.setDex(swapRouter, positionManager, FEE_TIER, TICK_LOWER, TICK_UPPER));
  await send(furnace.setEmissions(await addr(emissions)));
  await send(furnace.setTreasury(PAYEES.treasury));

  // The only minter, granted before the freeze. After the freeze no minter can ever be added.
  await send(jrok.grantRole(await jrok.MINTER_ROLE(), await addr(emissions)));
  await send(jrok.updateAllocations("liquidity", LP_PREMINT));
  await send(jrok.adminMint(await addr(furnace), LP_PREMINT, "liquidity"));
  await send(jrok.freezeAllocations());
  log("10M JROK in the Furnace. Allocations and minters frozen.");

  const contracts = {
    JROKToken: await addr(jrok),
    EmissionsManager: await addr(emissions),
    JunkieRegistry: await addr(registry),
    ERC6551Registry: await addr(reg6551),
    JunkieWalletImpl: await addr(walletImpl),
    Staking: await addr(staking),
    Furnace: await addr(furnace),
    SaleSplitter: await addr(splitter),
    NFT: nft,
  };
  const implementations = {};
  for (const name of UPGRADEABLE) {
    implementations[name] = await upgrades.erc1967.getImplementationAddress(contracts[name]);
  }
  return {
    network: network.name,
    chainId: String((await ethers.provider.getNetwork()).chainId),
    deployer: admin,
    admin,
    timestamp: new Date().toISOString(),
    startBlock,
    endBlock: await ethers.provider.getBlockNumber(),
    contracts,
    implementations,
    payees: { ...PAYEES, furnace: contracts.Furnace },
    external: {
      weth,
      swapRouter: swapRouter || null,
      positionManager: positionManager || null,
      ogPipes: ogPipes || null,
      seaDrop: SEADROP,
    },
  };
}

/** Run a script's main(); print the reason and exit 1 if it throws. */
const cli = (main) =>
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });

module.exports = {
  PAYEES, SEADROP, LP_PREMINT, FEE_TIER, TICK_LOWER, TICK_UPPER, UPGRADEABLE,
  deploymentFile, loadDeployment, attach, deployStack, cli,
};
