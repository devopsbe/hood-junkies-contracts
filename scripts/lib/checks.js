/**
 * Read-only assertions over a deployment record. Returns [{ name, pass, detail }].
 * Used by scripts/check-deployment.js and by the fork rehearsal.
 */
const { ethers, upgrades } = require("hardhat");
const { attach, PAYEES, LP_PREMINT, FEE_TIER, TICK_LOWER, TICK_UPPER, UPGRADEABLE } = require("./stack");

const norm = (v) => String(v).toLowerCase();
// keccak256(abi.encode(uint256(keccak256("openzeppelin.storage.Initializable")) - 1)) & ~bytes32(uint256(0xff))
const INITIALIZABLE_SLOT = "0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00";

/**
 * @param {object} info deployment record from deployStack
 * @param {{seaDrop?: boolean}} opts seaDrop=false skips the drop payout and royalty checks
 */
async function checkDeployment(info, { seaDrop = true } = {}) {
  const results = [];
  const c = info.contracts;
  const x = info.external;
  const k = await attach(info);
  const admin = info.admin || info.deployer;

  // Compare a read against what it should be. A reverting read is a failure, not a crash.
  const eq = async (name, read, want) => {
    try {
      const got = await read;
      results.push({ name, pass: norm(got) === norm(want), detail: `got ${got}, want ${want}` });
    } catch (e) {
      results.push({ name, pass: false, detail: e.shortMessage || e.message });
    }
  };

  for (const [name, a] of Object.entries(c)) {
    await eq(`${name} has code`, ethers.provider.getCode(a).then((code) => code.length > 2), true);
  }

  await eq("Staking.nftContract", k.staking.nftContract(), c.NFT);
  await eq("Staking.jrokToken", k.staking.jrokToken(), c.JROKToken);
  await eq("Staking.emissionsManager", k.staking.emissionsManager(), c.EmissionsManager);
  await eq("Staking.registry", k.staking.registry(), c.ERC6551Registry);
  await eq("Staking.accountImplementation", k.staking.accountImplementation(), c.JunkieWalletImpl);
  await eq("Staking.furnace", k.staking.furnace(), c.Furnace);
  if (x.ogPipes) await eq("Staking.ogPipes", k.staking.ogPipes(), x.ogPipes);
  await eq("ERC6551Registry.stakingManager", k.reg6551.stakingManager(), c.Staking);
  await eq(
    "JunkieWallet implementation is locked",
    k.walletImpl.initialize.staticCall(admin, 1, c.NFT, 1).then(() => "open", () => "locked"),
    "locked"
  );

  await eq("Emissions.staking", k.emissions.staking(), c.Staking);
  await eq("Emissions.registry", k.emissions.registry(), c.JunkieRegistry);
  await eq("Emissions.jrokToken", k.emissions.jrokToken(), c.JROKToken);
  await eq("Furnace holds GOVERNOR_ROLE", k.emissions.hasRole(await k.emissions.GOVERNOR_ROLE(), c.Furnace), true);

  await eq("Registry.nftContract", k.registry.nftContract(), c.NFT);
  await eq("Registry.stakingContract", k.registry.stakingContract(), c.Staking);
  await eq("Registry.jrokToken", k.registry.jrokToken(), c.JROKToken);
  await eq("Registry.furnace", k.registry.furnace(), c.Furnace);
  await eq("Registry.collectionSize", k.registry.collectionSize(), 2222);

  await eq("Furnace.jrok", k.furnace.jrok(), c.JROKToken);
  await eq("Furnace.weth", k.furnace.weth(), x.weth);
  if (x.swapRouter) {
    await eq("Furnace.swapRouter", k.furnace.swapRouter(), x.swapRouter);
    await eq("Furnace.positionManager", k.furnace.positionManager(), x.positionManager);
    await eq("Furnace.feeTier", k.furnace.feeTier(), FEE_TIER);
    await eq("Furnace.tickLower", k.furnace.tickLower(), TICK_LOWER);
    await eq("Furnace.tickUpper", k.furnace.tickUpper(), TICK_UPPER);
  }
  await eq("Furnace.emissions", k.furnace.emissions(), c.EmissionsManager);
  await eq("Furnace.treasury", k.furnace.treasury(), PAYEES.treasury);

  const MINTER = await k.jrok.MINTER_ROLE();
  await eq("JROK allocations frozen", k.jrok.allocationsFrozen(), true);
  await eq("EmissionsManager is a minter", k.jrok.hasRole(MINTER, c.EmissionsManager), true);
  await eq("Admin is not a minter", k.jrok.hasRole(MINTER, admin), false);
  await eq("Deployer is not a minter", k.jrok.hasRole(MINTER, info.deployer), false);
  // Minters cannot be added after the freeze, so the grants inside the deploy block range are all of them.
  await eq(
    "Only minter ever granted is EmissionsManager",
    k.jrok
      .queryFilter(k.jrok.filters.RoleGranted(MINTER), info.startBlock, info.endBlock)
      .then((logs) => logs.map((l) => norm(l.args.account)).join(",")),
    c.EmissionsManager
  );
  if ((await k.furnace.lpTokenId()) === 0n) {
    await eq("10M JROK premint is in the Furnace", k.jrok.balanceOf(c.Furnace), LP_PREMINT);
    await eq("JROK total supply is the premint", k.jrok.totalSupply(), LP_PREMINT);
  }

  await eq("Splitter.glyph", k.splitter.glyph(), PAYEES.glyph);
  await eq("Splitter.uncleB", k.splitter.uncleB(), PAYEES.uncleB);
  await eq("Splitter.ogbe", k.splitter.ogbe(), PAYEES.ogbe);
  await eq("Splitter.treasury", k.splitter.treasury(), PAYEES.treasury);
  await eq("Splitter.furnace", k.splitter.furnace(), c.Furnace);

  for (const name of UPGRADEABLE) {
    const contract = await ethers.getContractAt(name, c[name]);
    await eq(`${name} implementation unchanged`, upgrades.erc1967.getImplementationAddress(c[name]), info.implementations[name]);
    // OpenZeppelin stores `_initialized` here; _disableInitializers() sets it to the uint64 maximum.
    await eq(
      `${name} implementation cannot be initialized`,
      ethers.provider.getStorage(info.implementations[name], INITIALIZABLE_SLOT).then((v) => v.slice(-16)),
      "ffffffffffffffff"
    );
    for (const role of ["DEFAULT_ADMIN_ROLE", "ADMIN_ROLE", "UPGRADER_ROLE"]) {
      await eq(`${name}: admin holds ${role}`, contract.hasRole(await contract[role](), admin), true);
      if (norm(admin) !== norm(info.deployer)) {
        await eq(`${name}: deployer gave up ${role}`, contract.hasRole(await contract[role](), info.deployer), false);
      }
    }
  }

  // After the Safe handoff the collections must have reached the Safe too (it has to accept them).
  if (norm(admin) !== norm(info.deployer)) {
    const owner = (a) => ethers.getContractAt(["function owner() view returns (address)"], a).then((o) => o.owner());
    await eq("NFT owner is the admin", owner(c.NFT), admin);
    if (x.ogPipes) await eq("OG Pipes owner is the admin", owner(x.ogPipes), admin);
  }

  if (seaDrop) {
    const drop = await ethers.getContractAt(
      ["function getCreatorPayoutAddress(address) view returns (address)"], x.seaDrop
    );
    const nft = await ethers.getContractAt(["function royaltyAddress() view returns (address)"], c.NFT);
    await eq("SeaDrop creator payout is the SaleSplitter", drop.getCreatorPayoutAddress(c.NFT), c.SaleSplitter);
    await eq("NFT royalty receiver is the Furnace", nft.royaltyAddress(), c.Furnace);
  }
  return results;
}

/** Every powerful role `account` holds across the stack, as "Contract.ROLE". Empty for a keeper-only key. */
async function adminRolesHeld(info, account) {
  const held = [];
  for (const name of UPGRADEABLE) {
    const contract = await ethers.getContractAt(name, info.contracts[name]);
    for (const role of ["DEFAULT_ADMIN_ROLE", "ADMIN_ROLE", "UPGRADER_ROLE"]) {
      if (await contract.hasRole(await contract[role](), account)) held.push(`${name}.${role}`);
    }
  }
  return held;
}

/** Throw unless every check passes. `what` says what was left untouched. */
async function requireChecks(info, opts, what) {
  const failed = (await checkDeployment(info, opts)).filter((r) => !r.pass);
  if (failed.length) {
    throw new Error(`${failed.length} deployment checks failed (first: ${failed[0].name}: ${failed[0].detail}). ${what}`);
  }
}

module.exports = { checkDeployment, adminRolesHeld, requireChecks };
