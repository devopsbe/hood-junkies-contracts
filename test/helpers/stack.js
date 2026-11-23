const { ethers, upgrades } = require("hardhat");

/**
 * Full protocol stack on mocks. Tokens 1 and 2 are Common and belong to user1.
 * Staking is started, the Furnace is wired, and the owner holds MINTER_ROLE for test funding.
 */
async function deployStack() {
  const [owner, user1, user2] = await ethers.getSigners();
  const deploy = async (name, ...args) => (await ethers.getContractFactory(name)).deploy(...args);
  const proxy = async (name, args) =>
    upgrades.deployProxy(await ethers.getContractFactory(name), args, { kind: "uups" });
  const at = (c) => c.getAddress();

  const nft = await deploy("MockERC721");
  const jrok = await proxy("JROKToken", [owner.address]);
  const junkieRegistry = await proxy("JunkieRegistry", [owner.address, await at(nft)]);
  const emissions = await proxy("EmissionsManager", [owner.address]);
  const registry = await deploy("ERC6551Registry");
  const walletImpl = await deploy("JunkieWallet");
  const staking = await proxy("Staking", [
    await at(nft),
    await at(jrok),
    await at(emissions),
    await at(registry),
    await at(walletImpl),
    owner.address,
  ]);
  const weth = await deploy("MockWETH");
  const furnace = await proxy("Furnace", [await at(jrok), await at(weth), owner.address]);
  const pipes = await deploy("MockERC1155");

  await registry.setStakingManager(await at(staking));
  await emissions.setStaking(await at(staking));
  await emissions.setRegistry(await at(junkieRegistry));
  await emissions.setJrokToken(await at(jrok));
  await junkieRegistry.setStakingContract(await at(staking));
  await junkieRegistry.setJrokToken(await at(jrok));
  await junkieRegistry.setFurnace(await at(furnace));
  await jrok.grantRole(await jrok.MINTER_ROLE(), await at(emissions));
  await jrok.grantRole(await jrok.MINTER_ROLE(), owner.address);
  await staking.setFurnace(await at(furnace));
  await staking.setOgPipes(await at(pipes));

  await junkieRegistry.setTokenRarityBatch([1, 2], [0, 0]);
  await nft.mintId(user1.address, 1);
  await nft.mintId(user1.address, 2);
  await staking.startStaking();

  /** Approve + stake, then return the Junkie Wallet contract for that token. */
  const stake = async (tokenId, signer = user1) => {
    await nft.connect(signer).approve(await at(staking), tokenId);
    await staking.connect(signer).stake(tokenId);
    return ethers.getContractAt("JunkieWallet", await staking.tokenBoundAccounts(tokenId));
  };

  return {
    owner, user1, user2, deploy,
    nft, jrok, junkieRegistry, emissions, registry, walletImpl, staking, weth, furnace, pipes, stake,
  };
}

module.exports = { deployStack };
