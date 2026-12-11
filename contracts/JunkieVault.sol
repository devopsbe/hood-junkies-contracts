// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/IERC721.sol";

/// @notice Holds Hood Junkies for the vending machine. This contract cannot stake.
///         Inventory stays on the admin wallet until the machine is ready, then `pull` deposits it here.
///         ETH sent here is forwarded to the SaleSplitter in the same transaction.
contract JunkieVault {
    address public immutable admin;
    IERC721 public immutable nft;
    address payable public immutable packPayee;

    error NotAdmin();
    error ZeroAddress();
    error ForwardFailed();

    constructor(address _admin, address _nft, address payable _packPayee) {
        if (_admin == address(0) || _nft == address(0) || _packPayee == address(0)) revert ZeroAddress();
        admin = _admin;
        nft = IERC721(_nft);
        packPayee = _packPayee;
    }

    /// @dev Pack ETH uses the same splitter as the Studio drop. The Furnace receives its 30% from there.
    receive() external payable {
        (bool ok, ) = packPayee.call{value: msg.value}("");
        if (!ok) revert ForwardFailed();
    }

    function pull(uint256[] calldata ids) external {
        if (msg.sender != admin) revert NotAdmin();
        for (uint256 i = 0; i < ids.length; i++) {
            nft.transferFrom(admin, address(this), ids[i]);
        }
    }

    function release(address to, uint256[] calldata ids) external {
        if (msg.sender != admin) revert NotAdmin();
        if (to == address(0)) revert ZeroAddress();
        for (uint256 i = 0; i < ids.length; i++) {
            nft.transferFrom(address(this), to, ids[i]);
        }
    }
}
