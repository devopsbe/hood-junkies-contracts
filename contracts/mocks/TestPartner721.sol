// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @notice Disposable partner ERC-721 for booster-slot tests. Not for mainnet.
/// @dev Junkie Wallets on this testnet do not implement ERC721Receiver, so a normal
///      safeTransferFrom into a TBA reverts. This override skips that check so the
///      kitchen Load button can park one of these in a Junkie Wallet.
contract TestPartner721 is ERC721 {
    address public owner;
    uint256 public nextId = 1;

    error NotOwner();
    error ZeroCount();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(string memory name_, string memory symbol_) ERC721(name_, symbol_) {
        owner = msg.sender;
    }

    function mint(address to, uint256 count) external onlyOwner {
        if (count == 0) revert ZeroCount();
        for (uint256 i = 0; i < count; i++) {
            _safeMint(to, nextId++);
        }
    }

    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory) public override {
        transferFrom(from, to, tokenId);
    }
}
