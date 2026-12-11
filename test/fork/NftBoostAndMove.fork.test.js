const { ethers } = require("hardhat");
const helpers = require("@nomicfoundation/hardhat-network-helpers");
const { runUpgrade } = require("../../scripts/upgrade-nft-and-jrok-move");

const ADMIN = "0xA0545E30eaD4362078466A1AFfA41049aE123109";

/**
 * Rehearses the NFT-boost and JROK-move upgrades on a fork of Robinhood mainnet.
 * Runs only with FORK=1. Does not write deployments/4663.json.
 */
(process.env.FORK ? describe : describe.skip)("Fork: NFT boost and JROK move", function () {
  this.timeout(900_000);

  it("upgrades all three without changing a trapped Junkie", async function () {
    await ethers.provider.send("hardhat_mine", []);
    await helpers.impersonateAccount(ADMIN);
    await helpers.setBalance(ADMIN, ethers.parseEther("10"));
    await runUpgrade(await ethers.getSigner(ADMIN), { persist: false });
  });
});
