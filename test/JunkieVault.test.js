const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("JunkieVault", function () {
  it("holds Junkies, refuses a stranger, and forwards ETH to the splitter", async function () {
    const [admin, holder, splitter, stranger] = await ethers.getSigners();
    const nft = await (await ethers.getContractFactory("TestHoodJunkieNFT")).deploy("ipfs://test/");
    const vault = await (
      await ethers.getContractFactory("JunkieVault")
    ).deploy(admin.address, await nft.getAddress(), splitter.address);

    await nft.mint(admin.address);
    await nft.connect(admin).setApprovalForAll(await vault.getAddress(), true);
    await vault.pull([1]);
    expect(await nft.ownerOf(1)).to.equal(await vault.getAddress());
    await expect(vault.connect(stranger).pull([1])).to.be.revertedWithCustomError(vault, "NotAdmin");

    await expect(vault.release(holder.address, [1])).to.not.be.reverted;
    expect(await nft.ownerOf(1)).to.equal(holder.address);

    const before = await ethers.provider.getBalance(splitter.address);
    await admin.sendTransaction({ to: await vault.getAddress(), value: ethers.parseEther("0.01") });
    expect((await ethers.provider.getBalance(splitter.address)) - before).to.equal(ethers.parseEther("0.01"));
    expect(await vault.packPayee()).to.equal(splitter.address);
  });
});