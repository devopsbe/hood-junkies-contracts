const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");

describe("JROKToken", function () {
  let jrok;
  let owner, minter, user1;

  beforeEach(async function () {
    [owner, minter, user1] = await ethers.getSigners();
    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await jrok.waitForDeployment();
  });

  it("initializes name, symbol, and max supply", async function () {
    expect(await jrok.name()).to.equal("Junkie Rock");
    expect(await jrok.symbol()).to.equal("JROK");
    expect(await jrok.MAX_SUPPLY()).to.equal(ethers.parseEther("889000000"));
  });

  it("freezes allocations after the LP premint", async function () {
    const lp = ethers.parseEther("10000000");
    await jrok.updateAllocations("liquidity", lp);
    await jrok.adminMint(user1.address, lp, "liquidity");
    expect(await jrok.totalSupply()).to.equal(lp);

    await jrok.freezeAllocations();
    expect(await jrok.allocationsFrozen()).to.equal(true);
    await expect(jrok.updateAllocations("liquidity", lp * 2n)).to.be.revertedWithCustomError(
      jrok,
      "AllocationsAreFrozen"
    );
    // Existing allocation is exhausted, so adminMint can never exceed what was published
    await expect(jrok.adminMint(user1.address, 1n, "liquidity")).to.be.revertedWithCustomError(
      jrok,
      "AllocationExceeded"
    );
    await expect(jrok.addMinter(minter.address)).to.be.revertedWithCustomError(jrok, "AllocationsAreFrozen");
  });

  it("mints with MINTER_ROLE", async function () {
    const MINTER_ROLE = await jrok.MINTER_ROLE();
    await jrok.grantRole(MINTER_ROLE, minter.address);
    const amount = ethers.parseEther("1000");
    await jrok.connect(minter).mint(user1.address, amount);
    expect(await jrok.balanceOf(user1.address)).to.equal(amount);
    expect(await jrok.totalSupply()).to.equal(amount);
  });

  it("rejects mint without MINTER_ROLE", async function () {
    await expect(jrok.connect(user1).mint(user1.address, 1n)).to.be.reverted;
  });

  it("enforces max supply", async function () {
    const MINTER_ROLE = await jrok.MINTER_ROLE();
    await jrok.grantRole(MINTER_ROLE, minter.address);
    const max = await jrok.MAX_SUPPLY();
    await jrok.connect(minter).mint(user1.address, max);
    await expect(jrok.connect(minter).mint(user1.address, 1n)).to.be.revertedWithCustomError(
      jrok,
      "MaxSupplyExceeded"
    );
  });
});
