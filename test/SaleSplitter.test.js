const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("SaleSplitter", function () {
  const GLYPH = "0xc7b88e0d49970607275aa138ce85f5d60b6fa52a";
  const UNCLE = "0xa7ce207e577b7b1ca3ab18f82beeaa63e0335d6f";
  const OGBE = "0x5355107f02c6c1ffeab373699ba12b8463062e1c";
  const TREASURY = "0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402";

  it("pays 1750 / 1750 / 500 / 3000 and leaves dust on the Furnace", async function () {
    const [sender] = await ethers.getSigners();
    const furnace = ethers.Wallet.createRandom().address;
    const Splitter = await ethers.getContractFactory("SaleSplitter");
    const splitter = await Splitter.deploy(GLYPH, UNCLE, OGBE, TREASURY, furnace);

    const value = 10_001n;
    const before = {
      glyph: await ethers.provider.getBalance(GLYPH),
      uncle: await ethers.provider.getBalance(UNCLE),
      ogbe: await ethers.provider.getBalance(OGBE),
      treasury: await ethers.provider.getBalance(TREASURY),
      furnace: await ethers.provider.getBalance(furnace),
    };

    await sender.sendTransaction({ to: await splitter.getAddress(), value });

    expect((await ethers.provider.getBalance(GLYPH)) - before.glyph).to.equal(1_750n);
    expect((await ethers.provider.getBalance(UNCLE)) - before.uncle).to.equal(1_750n);
    expect((await ethers.provider.getBalance(OGBE)) - before.ogbe).to.equal(500n);
    expect((await ethers.provider.getBalance(TREASURY)) - before.treasury).to.equal(3_000n);
    expect((await ethers.provider.getBalance(furnace)) - before.furnace).to.equal(3_001n);
    expect(await ethers.provider.getBalance(await splitter.getAddress())).to.equal(0n);
  });

  it("rejects a zero payee", async function () {
    const Splitter = await ethers.getContractFactory("SaleSplitter");
    await expect(Splitter.deploy(GLYPH, UNCLE, OGBE, TREASURY, ethers.ZeroAddress)).to.be.revertedWithCustomError(
      Splitter,
      "ZeroAddress"
    );
  });
});