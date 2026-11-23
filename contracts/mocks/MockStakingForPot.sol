// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPotHooks {
    function onStake(uint256 tokenId) external;
    function onUnstake(uint256 tokenId, address to) external;
}

/// @dev Test double. Records who staked a token id and forwards stake hooks to CommunityPot.
contract MockStakingForPot {
    mapping(uint256 => address) public tokenStaker;
    address public pot;

    function setPot(address p) external {
        pot = p;
    }

    function stake(uint256 tokenId, address who) external {
        tokenStaker[tokenId] = who;
        IPotHooks(pot).onStake(tokenId);
    }

    function unstake(uint256 tokenId) external {
        address who = tokenStaker[tokenId];
        IPotHooks(pot).onUnstake(tokenId, who);
        delete tokenStaker[tokenId];
    }
}
