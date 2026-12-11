const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");

describe("JunkieRegistry", function () {
  let registry, nft, jrok, furnace;
  let owner, user1;

  beforeEach(async function () {
    [owner, user1] = await ethers.getSigners();

    const MockERC721 = await ethers.getContractFactory("MockERC721");
    nft = await MockERC721.deploy();
    await nft.waitForDeployment();

    const JROKToken = await ethers.getContractFactory("JROKToken");
    jrok = await upgrades.deployProxy(JROKToken, [owner.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await jrok.waitForDeployment();

    const MockWETH = await ethers.getContractFactory("MockWETH");
    const weth = await MockWETH.deploy();
    await weth.waitForDeployment();

    const Furnace = await ethers.getContractFactory("Furnace");
    furnace = await upgrades.deployProxy(
      Furnace,
      [await jrok.getAddress(), await weth.getAddress(), owner.address],
      { initializer: "initialize", kind: "uups" }
    );
    await furnace.waitForDeployment();

    const JunkieRegistry = await ethers.getContractFactory("JunkieRegistry");
    registry = await upgrades.deployProxy(
      JunkieRegistry,
      [owner.address, await nft.getAddress()],
      { initializer: "initialize", kind: "uups" }
    );
    await registry.waitForDeployment();

    await registry.setJrokToken(await jrok.getAddress());
    await jrok.grantRole(await jrok.MINTER_ROLE(), owner.address);
  });

  it("sets rarity in batch", async function () {
    await registry.setTokenRarityBatch([1, 2, 3], [0, 1, 2]); // COMMON, UNCOMMON, RARE
    expect(await registry.getRarity(1)).to.equal(0);
    expect(await registry.getRarity(2)).to.equal(1);
    expect(await registry.getRarity(3)).to.equal(2);
  });

  it("freezes rarity permanently", async function () {
    await registry.setTokenRarity(1, 3);
    await registry.freezeRarity();
    await expect(registry.setTokenRarity(1, 0)).to.be.revertedWithCustomError(registry, "RarityIsFrozen");
    await expect(registry.setTokenRarityBatch([2], [0])).to.be.revertedWithCustomError(
      registry,
      "RarityIsFrozen"
    );
    expect(await registry.getRarity(1)).to.equal(3);
  });

  it("draftFaction fails closed without a Furnace", async function () {
    await nft.mintId(user1.address, 1);
    await expect(registry.connect(user1).draftFaction(1, 1)).to.be.revertedWithCustomError(
      registry,
      "FurnaceNotSet"
    );
  });

  it("draftFaction sends 2000 × 2^n JROK to the Furnace", async function () {
    await registry.setFurnace(await furnace.getAddress());
    await nft.mintId(user1.address, 1);

    const base = await registry.FACTION_DRAFT_BASE_COST();
    expect(base).to.equal(ethers.parseEther("2000"));

    await jrok.mint(user1.address, base * 3n);
    await jrok.connect(user1).approve(await registry.getAddress(), base * 3n);

    await registry.connect(user1).draftFaction(1, 1); // EL_RESONANCIA
    expect(await registry.tokenFaction(1)).to.equal(1);
    expect(await registry.factionSwitchCount(1)).to.equal(1);
    expect(await jrok.balanceOf(await furnace.getAddress())).to.equal(base);

    await registry.connect(user1).draftFaction(1, 2); // switch → 4000
    expect(await jrok.balanceOf(await furnace.getAddress())).to.equal(base * 3n);
    expect(await jrok.balanceOf(await registry.getAddress())).to.equal(0n);
  });

  it("first draft can claim NULLS; repeating it reverts; a switch doubles", async function () {
    await registry.setFurnace(await furnace.getAddress());
    await nft.mintId(user1.address, 1);
    const base = await registry.FACTION_DRAFT_BASE_COST();
    await jrok.mint(user1.address, base * 3n);
    await jrok.connect(user1).approve(await registry.getAddress(), base * 3n);

    await registry.connect(user1).draftFaction(1, 0); // NULLS, 2000
    const info = await registry.getFactionInfo(1);
    expect(info.faction).to.equal(0);
    expect(info.draftedAt).to.be.gt(0n);
    expect(info.nextSwitchCost).to.equal(base * 2n);
    expect(await jrok.balanceOf(await furnace.getAddress())).to.equal(base);

    await expect(registry.connect(user1).draftFaction(1, 0)).to.be.revertedWithCustomError(
      registry,
      "AlreadyInFaction"
    );

    await registry.connect(user1).draftFaction(1, 1); // switch → 4000
    expect(await jrok.balanceOf(await furnace.getAddress())).to.equal(base * 3n);
  });
});
