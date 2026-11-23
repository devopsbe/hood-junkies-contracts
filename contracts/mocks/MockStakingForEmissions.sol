// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/** Minimal staking stub for EmissionsManager.previewRewards tests */
contract MockStakingForEmissions {
    mapping(uint256 => address) public tokenBoundAccounts;
    mapping(uint256 => uint256) public jrokBalanceSnapshot;
    mapping(uint256 => uint256) public overdriveLevel;
    uint256 public stakingStartTime;
    uint256 public ogBoonBps = 10_000;
    uint256 public nftBoosterBps;
    uint256 public erc20BoosterBps;

    function setTokenBoundAccount(uint256 tokenId, address wallet) external {
        tokenBoundAccounts[tokenId] = wallet;
    }

    function setJrokBalanceSnapshot(uint256 tokenId, uint256 bal) external {
        jrokBalanceSnapshot[tokenId] = bal;
    }

    function setStakingStartTime(uint256 t) external {
        stakingStartTime = t;
    }

    function setOgBoonBps(uint256 bps) external {
        ogBoonBps = bps;
    }

    function setNftBoosterBps(uint256 bps) external {
        nftBoosterBps = bps;
    }

    function setErc20BoosterBps(uint256 bps) external {
        erc20BoosterBps = bps;
    }

    function getNftBoosterBps(uint256) external view returns (uint256) {
        return nftBoosterBps;
    }

    function getErc20BoosterBps(uint256) external view returns (uint256) {
        return erc20BoosterBps;
    }

    function getOgBoonBps(uint256) external view returns (uint256) {
        return ogBoonBps;
    }
}
