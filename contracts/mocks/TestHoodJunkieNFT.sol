// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @notice Mintable Hood Junkies stand-in for local / testnet. Not for mainnet.
contract TestHoodJunkieNFT is ERC721 {
    uint256 public constant MAX_SUPPLY = 2222;

    address public owner;
    string public baseURI;
    uint256 private _nextId = 1;

    error NotOwner();
    error InvalidTokenId();
    error MaxSupplyReached();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(string memory baseURI_) ERC721("Hood Junkies (Test)", "tJUNKIE") {
        owner = msg.sender;
        baseURI = baseURI_;
    }

    function mint(address to) external onlyOwner returns (uint256 tokenId) {
        tokenId = _nextId++;
        if (tokenId > MAX_SUPPLY) revert MaxSupplyReached();
        _mint(to, tokenId);
    }

    function mintId(address to, uint256 tokenId) external onlyOwner {
        if (tokenId == 0 || tokenId > MAX_SUPPLY) revert InvalidTokenId();
        if (tokenId >= _nextId) _nextId = tokenId + 1;
        _mint(to, tokenId);
    }

    function setBaseURI(string calldata uri) external onlyOwner {
        baseURI = uri;
    }

    function totalMinted() external view returns (uint256) {
        return _nextId - 1;
    }

    function _baseURI() internal view override returns (string memory) {
        return baseURI;
    }
}
