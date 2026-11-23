// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Single post-mint sink. Pulls JROK from the caller (Junkie Wallet fee, faction draft).
interface IFurnace {
    function collectJROKFee(uint256 amount) external;
}
